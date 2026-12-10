'use strict';

const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');

const sessionId = /^[a-zA-Z0-9-]+$/;
const rolloutId = /-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const activeTimeout = 15 * 60_000;

function timestamp(value) {
  return Date.parse(value) || 0;
}

async function readSessions(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const sessions = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (typeof row.id === 'string' && sessionId.test(row.id)) sessions.set(row.id, row);
    } catch { /* The index may be mid-write. */ }
  }
  return [...sessions.values()];
}

function updateHistory(history, line) {
  if (!/"(?:role|type)"\s*:\s*"(?:user|assistant|user_message|task_started|task_complete|turn_aborted|agent_message)"/.test(line)) return;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }

  const payload = event?.payload;
  const time = timestamp(event?.timestamp);
  if (!payload || !time) return;

  if (event.type === 'response_item' && payload.type === 'message') {
    const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
    if (payload.role === 'user' && kinds?.some(kind => typeof kind === 'string' && kind.startsWith('user.'))) {
      history.lastPrompt = Math.max(history.lastPrompt, time);
    } else if (payload.role === 'assistant' && payload.phase === 'final_answer') {
      if (history.turn) history.turn.hasFinal = true;
    }
  }

  if (event.type !== 'event_msg') return;
  if (payload.root_turn_id && payload.turn_id && payload.root_turn_id !== payload.turn_id) return;

  switch (payload.type) {
    case 'user_message':
      history.lastPrompt = Math.max(history.lastPrompt, time);
      break;
    case 'task_started':
      if (history.turn?.id !== payload.turn_id || !history.turn) {
        history.turn = { id: payload.turn_id, hasFinal: false };
      }
      break;
    case 'agent_message':
      if (history.turn && payload.phase === 'final_answer') history.turn.hasFinal = true;
      break;
    case 'task_complete':
    case 'turn_aborted': {
      const matchesTurn = history.turn && (!payload.turn_id || !history.turn.id || payload.turn_id === history.turn.id);
      if (payload.type === 'task_complete' && !payload.error &&
          ((matchesTurn && history.turn.hasFinal) || payload.last_agent_message)) {
        history.lastReply = Math.max(history.lastReply, time);
      }
      if (matchesTurn) history.turn = null;
      break;
    }
  }
}

async function readHistory(file, previous) {
  const stat = await fs.stat(file);
  const sameFile = previous?.ino === stat.ino && previous.dev === stat.dev;
  if (sameFile && previous.size === stat.size && previous.mtime === stat.mtimeMs) return previous;

  const history = sameFile && stat.size > previous.size
    ? { ...previous, turn: previous.turn && { ...previous.turn } }
    : { offset: 0, lastPrompt: 0, lastReply: 0, turn: null };
  let lineParts = [];
  let lineBytes = 0;
  if (stat.size > history.offset) {
    for await (const chunk of createReadStream(file, { start: history.offset, end: stat.size - 1 })) {
      let start = 0;
      for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, start)) {
        const part = chunk.subarray(start, newline);
        const line = lineParts.length ? Buffer.concat([...lineParts, part]) : part;
        updateHistory(history, line.toString('utf8'));
        history.offset += lineBytes + part.length + 1;
        start = newline + 1;
        lineParts = [];
        lineBytes = 0;
      }
      if (start < chunk.length) {
        lineParts.push(chunk.subarray(start));
        lineBytes += chunk.length - start;
      }
    }
  }
  return { ...history, ino: stat.ino, dev: stat.dev, mtime: stat.mtimeMs, size: stat.size };
}

class HistoryStore {
  constructor(home) {
    this.index = path.join(home, 'session_index.jsonl');
    this.root = path.join(home, 'sessions');
    this.files = new Map();
    this.cache = new Map();
    this.lastScan = 0;
  }

  async scanFiles() {
    try {
      const entries = await fs.readdir(this.root, { recursive: true, withFileTypes: true });
      const files = new Map();
      for (const entry of entries) {
        const id = entry.isFile() && rolloutId.exec(entry.name)?.[1];
        if (id) files.set(id, path.join(entry.parentPath || entry.path, entry.name));
      }
      this.files = files;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.files.clear();
    }
    this.lastScan = Date.now();
  }

  async list() {
    const sessions = await readSessions(this.index);
    if (!this.lastScan || (sessions.some(row => !this.files.has(row.id)) && Date.now() - this.lastScan >= 3_000)) {
      await this.scanFiles();
    }
    const now = Date.now();
    const rows = [];
    // Read one stream at a time to keep memory bounded even for long conversations.
    for (const row of sessions) {
      const file = this.files.get(row.id);
      let history;
      if (file) {
        try {
          history = await readHistory(file, this.cache.get(row.id));
          this.cache.set(row.id, history);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          this.files.delete(row.id);
          this.cache.delete(row.id);
        }
      }
      rows.push({
        id: row.id,
        title: typeof row.thread_name === 'string' ? row.thread_name.trim() : '',
        lastPrompt: history?.lastPrompt || timestamp(row.updated_at),
        lastReply: history?.lastReply || 0,
        working: Boolean(history?.turn && now - history.mtime < activeTimeout),
      });
    }
    const ids = new Set(rows.map(row => row.id));
    for (const id of this.cache.keys()) {
      if (!ids.has(id)) this.cache.delete(id);
    }
    return rows.sort((a, b) => b.lastPrompt - a.lastPrompt || a.id.localeCompare(b.id));
  }
}

module.exports = { HistoryStore, readHistory, sessionId };
