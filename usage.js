'use strict';

const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { version } = require('./package.json');

function rpc(binary, codexHome, method, params) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['app-server', '--listen', 'stdio://'], {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const output = readline.createInterface({ input: child.stdout });
    const timeout = setTimeout(() => finish(null, new Error('Codex request timed out')), 15_000);
    let settled = false;

    function finish(result, error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      output.close();
      child.stdin.end();
      child.kill();
      if (error) reject(error);
      else resolve(result);
    }

    function send(message) {
      child.stdin.write(JSON.stringify(message) + '\n');
    }

    child.on('error', error => finish(null, error));
    child.on('exit', () => finish(null, new Error('Codex app server closed')));
    child.stdin.on('error', error => finish(null, error));
    output.on('line', line => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id !== 1 && message.id !== 2) return;
      if (message.error) {
        finish(null, new Error('Codex app server rejected the request'));
      } else if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method, params });
      } else {
        finish(message.result);
      }
    });

    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'ali_local_sessions', version } } });
  });
}

async function readUsage(binary, codexHome, includeDetails = false) {
  const result = await rpc(binary, codexHome, 'account/rateLimits/read', { excludeResetCreditDetails: !includeDetails });
  const snapshot = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  const windows = [snapshot?.primary, snapshot?.secondary]
    .filter(window => Number.isFinite(window?.usedPercent))
    .map(window => ({
      remaining: Math.min(100, Math.max(0, 100 - window.usedPercent)),
      minutes: window.windowDurationMins,
      reset: Number.isFinite(window.resetsAt) ? window.resetsAt * 1000 : null,
    }));
  const summary = result?.rateLimitResetCredits;
  const resetCredits = Number.isSafeInteger(summary?.availableCount) && summary.availableCount > 0 ? summary.availableCount : 0;
  const available = summary?.credits?.filter(credit => credit.status === 'available') ?? [];
  const expiries = available.map(credit => credit.expiresAt).filter(time => Number.isFinite(time) && time > 0);
  const noExpiry = resetCredits > 0 && available.length === resetCredits && available.every(credit => credit.expiresAt === null);
  return {
    windows: windows.sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity)),
    resetCredits,
    resetCreditExpiry: expiries.length ? Math.min(...expiries) * 1000 : noExpiry ? null : undefined,
    accountId: result?.accountId,
    creditId: available.find(credit => typeof credit.id === 'string')?.id,
  };
}

async function resetUsage(binary, codexHome, creditId, idempotencyKey) {
  const result = await rpc(binary, codexHome, 'account/rateLimitResetCredit/consume', { creditId, idempotencyKey });
  return result?.outcome;
}

module.exports = { readUsage, resetUsage };
