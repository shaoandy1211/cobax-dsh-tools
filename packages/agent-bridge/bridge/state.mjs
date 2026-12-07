import { foldTeam } from './team-mirror.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths.mjs';

export const ledger = path.join(dataDir, 'state.jsonl');
export const state = { cursor: 0, paused: false };
export const runs = new Map(), tasks = new Map();
export const notices = [], acknowledged = new Set();
export const controls = [];
const tails = new Map(), receipts = new Map();

function fold(e) {
  state.cursor = e.cursor;
  if (e.type === 'team') return foldTeam(e);
  if (e.type === 'control') {
    controls.push({cursor:e.cursor,at:e.at,action:e.action,actorSessionId:e.actorSessionId,
      originSessionId:e.originSessionId,taskId:e.taskId,runId:e.runId});
    if (e.action === 'claim') {
      const target = e.runId ? runs.get(e.runId) : tasks.get(e.taskId);
      if (target) target.ownerSessionId = e.actorSessionId;
    }
    if (e.action === 'pause' || e.action === 'resume') {
      const target = e.taskId ? tasks.get(e.taskId) : state;
      target.paused = e.action === 'pause';
    }
    return;
  }
  if (e.runId) {
    if (!runs.has(e.runId)) runs.set(e.runId, {});
    const r = Object.assign(runs.get(e.runId), e.patch);
    r.source = 'bridge';
    r.originSessionId ??= tasks.get(r.taskId)?.spec?.originSessionId ?? null;
    r.ownerSessionId ??= tasks.get(r.taskId)?.ownerSessionId ?? r.originSessionId;
    if (e.type === 'progress') tails.set(e.runId, ((tails.get(e.runId) || '') + e.text).slice(-131072));
    if (e.notice) notices.push(e.notice);
  } else if (e.taskId) {
    if (!tasks.has(e.taskId)) tasks.set(e.taskId, {});
    Object.assign(tasks.get(e.taskId), e.patch);
  } else if (e.receiptId) receipts.set(e.receiptId,e.patch);
  else if (e.type === 'notify') {
    if (e.patch.ack) for (const id of e.patch.ack) acknowledged.add(id);
    else notices.push(e.patch);
  } else if (e.action === 'pause' || e.action === 'resume') state.paused = e.action === 'pause';
}
export function append(fields) {
  const event = { cursor: state.cursor + 1, at: new Date().toISOString(), ...fields };
  fs.appendFileSync(ledger, JSON.stringify(event) + '\n', { mode: 0o600, flush: true });
  fold(event);
}
export function wakeReceipt(action, id, ack) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw Error('invalid receipt id');
  const existing = receipts.get(id);
  if (action === 'read') return existing || null;
  if (action === 'reserve' && existing) return { created:false, receipt:existing };
  if (action === 'confirm' && (!existing || !ack?.ok || typeof ack.sessionId !== 'string')) throw Error('invalid acknowledgement');
  if (action !== 'reserve' && action !== 'confirm') throw Error('invalid receipt action');
  const patch = action === 'reserve' ? {} : ack;
  append({ type:'wake', receiptId:id, patch });
  return { created:action === 'reserve', receipt:patch };
}
export function logView(r) {
  const lines = (tails.get(r.id) || '').split(/[\r\n]+/).filter(Boolean).slice(-200);
  return { lines, bytes: r.outputBytes || 0, mtime: Date.parse(r.lastOutputAt) || 0 };
}

// Ignore an interrupted final append. A malformed committed row is a hard error.
function* rows(file) {
  if (!fs.existsSync(file)) return;
  const fd = fs.openSync(file, file === ledger ? 'r+' : 'r');
  try {
    const buffer = Buffer.alloc(65536);
    let partial = Buffer.alloc(0), bytes = 0, size;
    while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      bytes += size;
      const chunk = Buffer.concat([partial, buffer.subarray(0,size)]);
      let start = 0, end;
      while ((end = chunk.indexOf(10,start)) !== -1) {
        if (end > start) yield JSON.parse(chunk.toString('utf8',start,end));
        start = end + 1;
      }
      partial = chunk.subarray(start);
    }
    if (file === ledger && partial.length) fs.ftruncateSync(fd,bytes-partial.length);
  } finally { fs.closeSync(fd); }
}
function migrate() {
  const tmp = ledger + '.import';
  const fd = fs.openSync(tmp, 'w', 0o600);
  let cursor = 0;
  const add = e => fs.writeSync(fd, JSON.stringify({ cursor: ++cursor, ...e }) + '\n');
  try {
    for (const { type: action, ...e } of rows(path.join(dataDir,'supervisor','tasks.jsonl'))) {
      add({ ...e, action, type: e.patch.report ? 'report' : action === 'wake' ? 'wake' : 'task' });
      cursor = e.cursor;
    }
    const dir = path.join(dataDir, 'runs');
    for (const id of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const file = path.join(dir, id, 'record.json');
      if (fs.existsSync(file)) add({ type:'run', runId:id, patch:JSON.parse(fs.readFileSync(file,'utf8')) });
    }
    for (const patch of rows(path.join(dataDir,'notifications.jsonl'))) add({ type:'notify', patch });
    const receiptsDir = path.join(dataDir, 'wake-receipts');
    for (const id of fs.existsSync(receiptsDir) ? fs.readdirSync(receiptsDir) : []) {
      if (/^[0-9a-f]{64}$/.test(id)) add({ type:'wake', receiptId:id, patch:JSON.parse(fs.readFileSync(path.join(receiptsDir,id),'utf8')) });
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, ledger);
}
export function replay() {
  if (!fs.existsSync(ledger)) migrate();
  for (const e of rows(ledger)) {
    if (e.cursor !== state.cursor + 1) throw Error('state.jsonl cursor discontinuity');
    fold(e);
  }
}
