'use strict';

const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { HistoryStore, sessionId } = require('./history');
const { readUsage, resetUsage } = require('./usage');
const strings = require('./media/strings');

const editorType = 'chatgpt.conversationEditor';
const editorBridge = 'aliLocal.codexSessionTabs.editorBridge';
const hasLocalBridge = fs.existsSync(path.join(__dirname, 'editor-bridge.cjs'));
const usageInterval = 5 * 60_000;
const seenKey = id => 'seen.' + id;
const languageChoices = ['auto', 'en', 'fa'];

function languagePreference() {
  const choice = vscode.workspace.getConfiguration('codexSessionTabs').get('language');
  return languageChoices.includes(choice) ? choice : 'auto';
}

function panelLanguage(preference = languagePreference()) {
  if (preference !== 'auto') return preference;
  return /^fa(?:-|$)/i.test(vscode.env.language) ? 'fa' : 'en';
}

function sessionViewColumn() {
  const groups = vscode.window.tabGroups;
  const hasCodex = group => group.tabs.some(tab => tab.input?.viewType === editorType);
  if (hasCodex(groups.activeTabGroup)) return groups.activeTabGroup.viewColumn;
  return (groups.all.find(hasCodex) || groups.activeTabGroup).viewColumn;
}

async function openSessionTab(uri, viewColumn = sessionViewColumn()) {
  try {
    await vscode.commands.executeCommand('vscode.openWith', uri, editorType, {
      viewColumn, preserveFocus: false, preview: false,
    });
    return true;
  } catch {
    void vscode.window.showErrorMessage(strings[panelLanguage()].openFailed);
    return false;
  }
}

function sessionInTab(tab, bindings) {
  const input = tab?.input;
  if (input?.viewType !== editorType || input.uri?.scheme !== 'openai-codex' || input.uri.authority !== 'route') return;
  return /^\/local\/([a-zA-Z0-9-]+)$/.exec(input.uri.path)?.[1] || bindings.get(input.uri.toString());
}

function codexBinary() {
  const extension = vscode.extensions.getExtension('openai.chatgpt');
  const platform = { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform];
  const arch = { arm64: 'aarch64', x64: 'x86_64' }[process.arch];
  if (!extension || !platform || !arch) return;
  const binary = process.platform === 'win32' ? 'codex.exe' : 'codex';
  return path.join(extension.extensionPath, 'bin', `${platform}-${arch}`, binary);
}

function html(webview, mediaRoot) {
  const url = file => webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, file));
  const preference = languagePreference();
  const language = panelLanguage(preference);
  const words = strings[language];
  const selected = choice => choice === preference ? ' selected' : '';
  return `<!doctype html>
<html lang="${language}" dir="${language === 'fa' ? 'rtl' : 'ltr'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src ${webview.cspSource};">
  <link rel="stylesheet" href="${url('panel.css')}">
  <script defer src="${url('strings.js')}"></script>
  <script defer src="${url('panel.js')}"></script>
</head>
<body>
  <section class="usage" aria-labelledby="usage-heading">
    <div class="section-line">
      <div class="usage-heading">
        <h2 id="usage-heading">${words.usage}</h2>
        <span id="usage-source"></span>
      </div>
      <select id="panel-language" aria-label="${words.language}" title="${words.language}">
        <option value="auto"${selected('auto')}>${words.automaticLanguage}</option>
        <option value="en" lang="en"${selected('en')}>English</option>
        <option value="fa" lang="fa"${selected('fa')}>فارسی</option>
      </select>
    </div>
    <div id="usage-windows"></div>
    <div id="reset-action" class="section-line reset-action" hidden>
      <span id="reset-credit-count"></span>
      <button id="reset-usage" class="reset-button" type="button">${words.reset}</button>
      <p class="reset-credit-timing"><span id="reset-credit-expiry"></span> <span id="reset-credit-remaining"></span></p>
    </div>
  </section>
  <section class="sessions" aria-label="${words.sessions}">
    <div id="filters" class="filters" role="group" aria-label="${words.filters}"></div>
    <ul id="session-list" aria-label="${words.sessionList}"></ul>
    <div id="list-message" role="status">${words.loadingSessions}</div>
  </section>
</body>
</html>`;
}

function activate(context) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const history = new HistoryStore(home);
  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');
  const baselineKey = 'readTrackingStartedAt';
  const baseline = context.globalState.get(baselineKey, Date.now());
  if (context.globalState.get(baselineKey) === undefined) {
    void context.globalState.update(baselineKey, baseline).then(undefined, console.error);
  }

  let rows = [];
  let listStatus = 'loading';
  let usage = { status: 'loading', windows: [], checkedAt: 0, resetCredits: 0 };
  let quotaAccountId;
  let resetPending = false;
  let viewedId;
  let bindings = new Map();
  let view;
  let ready = false;
  let lastMessage;
  let listRequest;
  let pendingList = false;
  let usageRequest;
  let timer;
  let disposed = false;

  function focusedSession() {
    if (!vscode.window.state.focused) return;
    return sessionInTab(vscode.window.tabGroups.activeTabGroup.activeTab, bindings);
  }

  function callEditorBridge(action, value) {
    if (!hasLocalBridge) return;
    return vscode.commands.executeCommand(editorBridge, action, value).then(result => result, () => undefined);
  }

  async function syncEditorTabs() {
    if (!hasLocalBridge) return;
    const known = await callEditorBridge('bindings');
    bindings = new Map((known || []).map(({ uri, id }) => [uri, id]));
    if (known?.length) {
      const titles = rows.filter(row => row.title).map(row => [row.id, row.title]);
      await callEditorBridge('titles', titles);
    }
  }

  function publish() {
    if (!view || !ready || disposed) return;
    const activeId = focusedSession();
    const message = {
      listStatus,
      usage: { ...usage, resetPending },
      sessions: rows.map(row => ({
        ...row,
        title: row.title || strings[panelLanguage()].untitled,
        unread: row.lastReply > context.globalState.get(seenKey(row.id), baseline),
        selected: row.id === activeId,
      })),
    };
    const serialized = JSON.stringify(message);
    if (serialized === lastMessage) return;
    lastMessage = serialized;
    void view.webview.postMessage(message);
  }

  function recordSeen(id, time) {
    if (time > context.globalState.get(seenKey(id), baseline)) {
      return context.globalState.update(seenKey(id), time);
    }
  }

  async function markVisible() {
    const id = focusedSession();
    const previous = viewedId;
    viewedId = id;
    const row = rows.find(row => row.id === id);
    const left = previous && previous !== id ? recordSeen(previous, Date.now()) : undefined;
    await Promise.all([left, row && recordSeen(row.id, row.lastReply)]);
    publish();
  }

  function refreshList() {
    if (disposed) return;
    if (listRequest) {
      pendingList = true;
      return listRequest;
    }
    listRequest = history.list().then(async newRows => {
      rows = newRows;
      listStatus = 'ready';
      await syncEditorTabs();
      return markVisible();
    }).catch(error => {
      listStatus = 'unavailable';
      console.error('Codex Sessions: could not refresh session data', error.code || error.name);
      publish();
    }).finally(() => {
      listRequest = null;
      if (pendingList) {
        pendingList = false;
        void refreshList();
      }
    });
    return listRequest;
  }

  function refreshUsage(force = false) {
    if (disposed || usageRequest || resetPending || (!force && Date.now() - usage.checkedAt < usageInterval)) return;
    const binary = codexBinary();
    const update = binary ? readUsage(binary, home, true) : Promise.resolve({ windows: [] });
    usageRequest = update.then(({ windows, resetCredits, resetCreditExpiry, accountId, creditId }) => {
      if (!windows.length) throw new Error('No quota windows');
      quotaAccountId = accountId;
      usage = { status: 'ready', windows, resetCredits, resetCreditExpiry, canRedeem: Boolean(accountId && creditId), checkedAt: Date.now() };
    }).catch(() => {
      usage = { ...usage, resetCredits: 0, status: usage.windows.length ? 'stale' : 'unavailable', checkedAt: Date.now() };
    }).finally(() => {
      usageRequest = null;
      publish();
    });
    return usageRequest;
  }

  async function redeemReset() {
    const binary = codexBinary();
    if (!binary || resetPending || usage.status !== 'ready' || !usage.canRedeem) return;
    const accountId = quotaAccountId;
    const words = strings[panelLanguage()];
    resetPending = true;
    publish();
    try {
      const confirm = words.confirmReset;
      const selected = await vscode.window.showWarningMessage(
        words.resetQuestion,
        { modal: true, detail: words.resetDetail },
        confirm,
      );
      if (selected !== confirm) return;

      if (usageRequest) await usageRequest;
      usage = { ...usage, resetCredits: 0, canRedeem: false };
      const current = await readUsage(binary, home, true);
      if (current.accountId !== accountId) {
        void vscode.window.showInformationMessage(words.accountChanged);
        return;
      }
      if (!current.resetCredits || !current.creditId) {
        void vscode.window.showInformationMessage(words.creditUnavailable);
        return;
      }
      const outcome = await resetUsage(binary, home, current.creditId, randomUUID());
      const result = {
        reset: words.resetDone,
        nothingToReset: words.nothingToReset,
        noCredit: words.creditUnavailable,
        alreadyRedeemed: words.alreadyRedeemed,
      }[outcome];
      if (!result) throw new Error('Unknown reset outcome');
      void vscode.window.showInformationMessage(result);
    } catch {
      void vscode.window.showErrorMessage(words.resetUnknown);
    } finally {
      resetPending = false;
      void refreshUsage(true);
      publish();
    }
  }

  function scheduleRefresh() {
    if (timer || disposed || (!view?.visible && !bindings.size && !focusedSession())) return;
    timer = setTimeout(() => {
      timer = null;
      void refreshList();
    }, 450);
  }

  function startWatch(folder, options, shouldRefresh) {
    try {
      const watcher = fs.watch(folder, options, (_, filename) => {
        if (!filename || shouldRefresh(String(filename))) scheduleRefresh();
      });
      watcher.on('error', () => watcher.close());
      context.subscriptions.push({ dispose: () => watcher.close() });
    } catch { /* Polling also covers missing directories and unsupported file watchers. */ }
  }

  function renderPanel() {
    ready = false;
    lastMessage = undefined;
    view.webview.html = html(view.webview, mediaRoot);
  }

  const panel = vscode.window.registerWebviewViewProvider('codexSessionTabs.sessions', {
    resolveWebviewView(nextView) {
      view = nextView;
      nextView.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
      const incoming = nextView.webview.onDidReceiveMessage(message => {
        if (message?.type === 'ready') {
          ready = true;
          lastMessage = undefined;
          publish();
          void refreshList();
          void refreshUsage();
        }
        if (message?.type === 'open' && rows.some(row => row.id === message.id)) {
          void vscode.commands.executeCommand('codexSessionTabs.open', message.id);
        }
        if (message?.type === 'resetUsage') void redeemReset();
        if (message?.type === 'changeLanguage' && languageChoices.includes(message.language)) {
          void vscode.workspace.getConfiguration('codexSessionTabs')
            .update('language', message.language, vscode.ConfigurationTarget.Global)
            .then(undefined, () => {
              if (view === nextView) renderPanel();
              void vscode.window.showErrorMessage(strings[panelLanguage()].languageSaveFailed);
            });
        }
      });
      const visibility = nextView.onDidChangeVisibility(() => {
        if (nextView.visible) {
          void refreshList();
          void refreshUsage();
        }
      });
      nextView.onDidDispose(() => {
        incoming.dispose();
        visibility.dispose();
        if (view === nextView) {
          view = undefined;
          ready = false;
        }
      });
      renderPanel();
    },
  }, { webviewOptions: { retainContextWhenHidden: true } });

  const tabsChanged = () => {
    void markVisible().catch(console.error);
    scheduleRefresh();
  };
  context.subscriptions.push(
    panel,
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!view || !event.affectsConfiguration('codexSessionTabs.language')) return;
      renderPanel();
    }),
    vscode.window.onDidChangeWindowState(tabsChanged),
    vscode.window.tabGroups.onDidChangeTabs(tabsChanged),
    vscode.window.tabGroups.onDidChangeTabGroups(tabsChanged),
    vscode.commands.registerCommand('codexSessionTabs.syncTabs', () => refreshList()),
    vscode.commands.registerCommand('codexSessionTabs.open', async id => {
      if (typeof id !== 'string' || !sessionId.test(id)) return;
      if (!await callEditorBridge('focus', id)) {
        const group = vscode.window.tabGroups.all.find(item => item.tabs.some(tab => sessionInTab(tab, bindings) === id));
        const existing = group?.tabs.find(tab => sessionInTab(tab, bindings) === id);
        const uri = existing?.input.uri || vscode.Uri.from({ scheme: 'openai-codex', authority: 'route', path: `/local/${id}` });
        if (!await openSessionTab(uri, group?.viewColumn)) return;
      }
      await refreshList();
      const row = rows.find(row => row.id === id);
      if (row) await recordSeen(id, row.lastReply);
      publish();
    }),
    vscode.commands.registerCommand('codexSessionTabs.refresh', () =>
      Promise.all([refreshList(), refreshUsage(true)])),
    vscode.commands.registerCommand('codexSessionTabs.new', () =>
      openSessionTab(vscode.Uri.from({
        scheme: 'openai-codex', authority: 'route', path: '/extension/panel/new', fragment: randomUUID(),
      }))),
  );

  startWatch(home, {}, name => name === 'session_index.jsonl');
  startWatch(history.root, { recursive: true }, name => name.endsWith('.jsonl'));

  const poll = setInterval(() => {
    if (view?.visible) void refreshUsage();
    if (view?.visible || bindings.size || focusedSession()) void refreshList();
  }, 4_000);
  context.subscriptions.push({
    dispose() {
      disposed = true;
      clearTimeout(timer);
      clearInterval(poll);
    },
  });
  scheduleRefresh();
}

module.exports = { activate };
