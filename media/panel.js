'use strict';

const vscode = acquireVsCodeApi();
const language = document.documentElement.lang;
const words = sessionStrings[language];
const format = (key, ...values) => words[key].replace(/\{(\d+)\}/g, (_, index) => values[index]);
const locale = language === 'fa' ? 'fa-IR' : 'en';
const filters = document.getElementById('filters');
const list = document.getElementById('session-list');
const listMessage = document.getElementById('list-message');
const usageSource = document.getElementById('usage-source');
const usageWindows = document.getElementById('usage-windows');
const resetAction = document.getElementById('reset-action');
const resetCreditCount = document.getElementById('reset-credit-count');
const resetCreditExpiry = document.getElementById('reset-credit-expiry');
const resetCreditRemaining = document.getElementById('reset-credit-remaining');
const resetButton = document.getElementById('reset-usage');
const languagePicker = document.getElementById('panel-language');
const filterOptions = [
  { id: 'all', label: words.all, includes: () => true },
  { id: 'working', label: words.working, includes: row => row.working },
  { id: 'unread', label: words.unread, includes: row => row.unread },
];
const numbers = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
const dateOptions = {
  calendar: language === 'fa' ? 'persian' : 'gregory',
  timeZone: language === 'fa' ? 'Asia/Tehran' : undefined,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
};
const dateTime = new Intl.DateTimeFormat(locale, { ...dateOptions, weekday: 'short', day: 'numeric', month: 'long' });
const expiryDate = new Intl.DateTimeFormat(locale, { ...dateOptions, year: 'numeric', month: 'long', day: 'numeric' });
const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
const duration = new Intl.ListFormat(locale);
const durationUnits = new Map(['day', 'hour', 'minute'].map(unit => [
  unit, new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }),
]));
let activeFilter = filterOptions.find(option => option.id === vscode.getState()?.filter) || filterOptions[0];
let model = { listStatus: 'loading', usage: { status: 'loading', windows: [] }, sessions: [] };
let latestUsage;
const nodesById = new Map();

resetButton.addEventListener('click', () => vscode.postMessage({ type: 'resetUsage' }));
languagePicker.addEventListener('change', () => vscode.postMessage({ type: 'changeLanguage', language: languagePicker.value }));

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

for (const option of filterOptions) {
  const button = element('button', 'filter', option.label);
  button.type = 'button';
  button.dataset.filter = option.id;
  option.count = element('span', 'count');
  button.append(option.count);
  filters.append(button);
  option.button = button;
  button.addEventListener('click', () => {
    activeFilter = option;
    vscode.setState({ filter: option.id });
    renderList();
  });
}

function usageLabel(minutes) {
  if (minutes === 10_080) return words.weekly;
  if (!Number.isFinite(minutes) || minutes <= 0) return words.usageWindow;
  if (minutes % 1_440 === 0) return format('days', numbers.format(minutes / 1_440));
  if (minutes % 60 === 0) return format('hours', numbers.format(minutes / 60));
  return format('minutes', numbers.format(minutes));
}

function expiryRemaining(expiry, now = Date.now()) {
  const remaining = expiry - now;
  if (remaining <= 0) return words.expired;
  const minutes = Math.floor(remaining / 60_000);
  if (minutes === 0) return words.lessThanMinute;
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor(minutes / 60) % 24;
  const units = days ? [[days, 'day'], [hours, 'hour']] : [[hours, 'hour'], [minutes % 60, 'minute']];
  const parts = units.filter(([value]) => value).map(([value, unit]) => durationUnits.get(unit).format(value));
  return format('timeLeft', duration.format(parts));
}

function renderCreditTiming() {
  const { resetCredits, resetCreditExpiry: expiry } = model.usage;
  if (resetAction.hidden) return;
  if (!Number.isFinite(expiry)) {
    resetCreditExpiry.textContent = expiry === null ? words.noExpiry : words.unknownExpiry;
    resetCreditRemaining.textContent = '';
    return;
  }
  resetCreditExpiry.textContent = format(resetCredits > 1 ? 'nearestExpiry' : 'expiry', expiryDate.format(expiry));
  resetCreditRemaining.textContent = expiryRemaining(expiry);
}

function renderUsage() {
  const updated = JSON.stringify(model.usage);
  if (updated === latestUsage) return;
  latestUsage = updated;
  const { status, windows, resetCredits, canRedeem, resetPending } = model.usage;
  resetAction.hidden = status !== 'ready' || !resetCredits;
  resetCreditCount.textContent = resetCredits ? format(resetCredits === 1 ? 'oneCredit' : 'credits', numbers.format(resetCredits)) : '';
  resetButton.hidden = !canRedeem;
  resetButton.disabled = !!resetPending;
  renderCreditTiming();
  usageSource.textContent = status === 'stale' ? words.stale : '';
  usageWindows.replaceChildren();
  if (!windows.length) {
    usageWindows.append(element('p', 'muted', status === 'loading' ? words.fetching : words.usageUnavailable));
    return;
  }
  for (const window of windows) {
    const name = usageLabel(window.minutes);
    const value = format('remaining', numbers.format(window.remaining));
    const group = element('div', 'quota');
    const line = element('div', 'section-line quota-label');
    line.append(element('span', '', name), element('strong', '', value));
    const bar = element('progress', 'quota-bar');
    bar.max = 100;
    bar.value = window.remaining;
    bar.classList.toggle('low', window.remaining <= 20);
    bar.setAttribute('aria-label', format('quotaLabel', name, value));
    const reset = window.reset ? format('resetsAt', dateTime.format(window.reset)) : words.resetTimeUnknown;
    group.append(line, bar, element('p', 'reset', reset));
    usageWindows.append(group);
  }
}

function age(timestamp) {
  if (!timestamp) return '';
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 1) return words.now;
  if (minutes < 60) return relative.format(-minutes, 'minute');
  if (minutes < 1_440) return relative.format(-Math.floor(minutes / 60), 'hour');
  if (minutes < 43_200) return relative.format(-Math.floor(minutes / 1_440), 'day');
  return dateTime.format(timestamp);
}

function renderRow(row) {
  let parts = nodesById.get(row.id);
  if (!parts) {
    const item = element('li');
    const button = element('button', 'session');
    button.type = 'button';
    const title = element('bdi', 'session-title');
    const time = element('time', 'session-time');
    button.append(title, time);
    button.addEventListener('click', () => vscode.postMessage({ type: 'open', id: row.id }));
    item.append(button);
    parts = { item, button, title, time };
    nodesById.set(row.id, parts);
  }
  const { item, button, title, time } = parts;
  button.classList.toggle('working', row.working);
  button.classList.toggle('unread', row.unread);
  button.classList.toggle('selected', row.selected);
  if (row.selected) button.setAttribute('aria-current', 'true');
  else button.removeAttribute('aria-current');

  title.textContent = row.title;
  time.textContent = age(row.lastPrompt);
  time.dateTime = row.lastPrompt ? new Date(row.lastPrompt).toISOString() : '';
  const tooltip = [row.title];
  if (row.working) tooltip.push(words.working);
  if (row.unread) tooltip.push(words.unreadResponse);
  if (row.lastPrompt) tooltip.push(format('latestMessage', dateTime.format(row.lastPrompt)));
  button.title = tooltip.join('\n');
  button.setAttribute('aria-label', tooltip.join(language === 'fa' ? '، ' : ', '));
  return item;
}

function renderList() {
  for (const option of filterOptions) {
    const count = model.sessions.filter(option.includes).length;
    option.count.textContent = numbers.format(count);
    option.button.setAttribute('aria-pressed', String(option === activeFilter));
  }

  const visible = model.sessions.filter(activeFilter.includes);
  const visibleIds = new Set(visible.map(row => row.id));
  const allIds = new Set(model.sessions.map(row => row.id));
  for (const [id, node] of nodesById) {
    if (!visibleIds.has(id)) node.item.remove();
    if (!allIds.has(id)) nodesById.delete(id);
  }
  const focused = document.activeElement;
  visible.forEach((row, index) => {
    const item = renderRow(row);
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] || null);
  });
  if (focused && list.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });

  const message = model.listStatus === 'loading' ? words.loadingSessions
    : model.listStatus === 'unavailable' ? words.sessionsUnavailable
    : visible.length ? ''
    : activeFilter.id === 'working' ? words.noWorking
    : activeFilter.id === 'unread' ? words.noUnread
    : words.noSessions;
  listMessage.textContent = message;
  listMessage.hidden = !message;
}

window.addEventListener('message', event => {
  model = event.data;
  renderUsage();
  renderList();
});

setInterval(() => {
  renderList();
  renderCreditTiming();
}, 30_000);
vscode.postMessage({ type: 'ready' });
