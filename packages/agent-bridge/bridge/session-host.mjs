/** Detached owner of the ACP processes. All clients, including run workers, use the same pool. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { acpClient, findCopilot, findKimi, findOpencode } from './bridge.mjs';
import { dataDir, endpoint } from './sessions.mjs';

const pool = new Map();
const ttl = Number(process.env.AGENT_BRIDGE_SESSION_TTL_MS || 30 * 60_000);
if (!Number.isFinite(ttl) || ttl <= 0) throw new Error('invalid session TTL');
let shuttingDown = false;

function info(s) {
  const { key, agent, cwd, model, sessionId, pid, lastActivity, usage, dead } = s;
  return { key, agent, cwd, model, sessionId, pid, hostPid: process.pid, busy: !!s.active, lastActivity, usage, dead };
}

async function request(s, method, params, timeoutMs) {
  const reply = await s.client.request(method, params, timeoutMs);
  if (reply.__timeout) throw Object.assign(new Error(method + ' timed out'), { code: 'ETIMEDOUT' });
  if (reply.__closed) throw new Error(s.agent + ' ACP disconnected during ' + method);
  if (reply.error) throw Object.assign(new Error(method + ': ' + reply.error.message), { code: reply.error.code });
  return reply.result;
}

function launch(key) {
  const [agent, cwd, model] = JSON.parse(key);
  let command, args;
  if (agent === 'copilot') {
    const { payload, loader } = findCopilot();
    command = payload || process.execPath;
    args = payload ? ['--acp'] : [loader, '--acp'];
  } else {
    const binary = agent === 'kimi' ? findKimi() : agent === 'opencode' && findOpencode();
    if (!binary) throw new Error(agent + ' CLI not found');
    command = binary.path;
    args = ['acp'];
  }
  const child = spawn(command, args, { cwd, windowsHide: true, stdio: 'pipe' });
  const s = { agent, cwd, model, key, child, pid: child.pid, dead: false, sessionId: null,
    lastActivity: Date.now(), usage: null, tail: Promise.resolve(), turns: new Map() };
  child.once('exit', () => { s.dead = true; });
  s.exited = new Promise(resolve => child.once('close', () => { s.dead = true; resolve(); }));
  s.client = acpClient(child, 45_000, {
    onUpdate({ sessionId, update }) {
      if (sessionId !== s.sessionId || !update) return;
      s.lastActivity = Date.now();
      if (update.sessionUpdate === 'usage_update') s.usage = update;
      s.active?.onEvent(update);
    },
    onRequest(method, params) {
      if (method !== 'session/request_permission') return;
      const options = params.options || [];
      const allow = s.active && !s.active.cancelled && params.sessionId === s.sessionId
        ? options.find(o => o.kind === 'allow_once') || options.find(o => o.kind === 'allow_always') : null;
      const outcome = allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' };
      fs.appendFileSync(path.join(dataDir, 'permissions.jsonl'), JSON.stringify({
        at: new Date().toISOString(), agent, sessionId: s.sessionId, turnId: s.active?.id,
        toolCallId: params.toolCall?.toolCallId, kind: params.toolCall?.kind, outcome,
      }) + '\n', { mode: 0o600 });
      return { outcome };
    },
  });
  s.ready = (async () => {
    try {
      await request(s, 'initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-agent-bridge', version: '0.3' } });
      const result = await request(s, 'session/new', { cwd, mcpServers: [] });
      s.sessionId = result.sessionId;
      if (!s.sessionId) throw new Error('session/new returned no sessionId');
      s.defaultMode = s.mode = result.modes?.currentModeId;
      const opt = result.configOptions?.find(o => o.category === 'model');
      if (model && (opt?.currentValue ?? result.models?.currentModelId) !== model) {
        if (opt) await request(s, 'session/set_config_option', { sessionId: s.sessionId, configId: opt.id, value: model });
        else await request(s, 'session/set_model', { sessionId: s.sessionId, modelId: model });
      }
    } catch (e) { await terminate(s); throw e; }
  })();
  return s;
}

async function terminate(s) {
  if (!s.dead && s.child.pid) {
    if (process.platform === 'win32') {
      const kill = spawn('taskkill', ['/PID', String(s.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      await new Promise(resolve => { kill.once('error', resolve); kill.once('close', resolve); });
    }
    if (!s.dead) s.child.kill('SIGKILL');
  }
  await s.exited;
}

async function ensure(key) {
  if (shuttingDown) throw new Error('session host is shutting down');
  let s = pool.get(key);
  if (s?.closing) { await s.closing; return ensure(key); }
  if (!s || s.dead) { s = launch(key); pool.set(key, s); }
  await s.ready;
  s.lastActivity = Date.now();
  return info(s);
}

function prompt(s, p, socket) {
  if (!s || s.dead || s.closing) throw new Error('session is closed');
  const id = p.turnId || randomUUID();
  if (s.turns.has(id)) throw new Error('turn already submitted');
  const skipped = Promise.withResolvers();
  const turn = { id, cancelled: false, skip: () => skipped.resolve({ finalText: '', usage: null, stopReason: 'cancelled' }) };
  s.turns.set(id, turn);
  const done = s.tail.then(async () => {
    await s.ready;
    const result = { finalText: '', stopReason: 'cancelled', usage: null };
    if (turn.cancelled || socket.destroyed) return result;
    if (s.closing || s.dead) throw new Error('session closed before turn started');
    s.active = turn;
    turn.onEvent = event => {
      if (event.sessionUpdate === 'agent_message_chunk' && event.content?.type === 'text') result.finalText += event.content.text;
      if (event.sessionUpdate === 'usage_update') result.usage = event;
      if (!socket.destroyed) socket.write(JSON.stringify({ event }) + '\n');
    };
    const sessionId = s.sessionId;
    const mode = p.mode === 'plan' ? 'plan' : s.defaultMode;
    if (s.agent === 'opencode' && mode !== s.mode) {
      if (!mode) throw new Error('cannot restore ACP default mode');
      await request(s, 'session/set_mode', { sessionId, modeId: mode });
      s.mode = mode;
    }
    if (turn.cancelled) return result;
    turn.sent = true;
    const reply = await request(s, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: p.text }] }, p.timeoutMs ?? 900_000);
    if (!reply?.stopReason) throw new Error('session/prompt returned no stopReason');
    return { ...result, stopReason: reply.stopReason, usage: reply.usage ?? result.usage };
  }).catch(async e => {
    // A timed-out request may still be executing. Retire its process before admitting another turn.
    if (e.code === 'ETIMEDOUT') await terminate(s);
    throw e;
  }).finally(() => {
    s.turns.delete(id);
    if (s.active === turn) s.active = null;
    s.lastActivity = Date.now();
  });
  s.tail = done.catch(() => {});
  turn.done = done;
  socket.once('close', () => { if (s.turns.has(id)) cancel(s, id).catch(() => {}); });
  return Promise.race([done, skipped.promise]);
}

async function cancel(s, id) {
  const turn = id ? s?.turns.get(id) : s?.active;
  if (!turn) return false;
  turn.cancelled = true;
  if (!turn.sent) { turn.skip(); return true; }
  s.client.notify('session/cancel', { sessionId: s.sessionId });
  const timer = setTimeout(() => { terminate(s).catch(() => {}); }, 5000);
  try { await turn.done; } finally { clearTimeout(timer); }
  return true;
}

function close(s) {
  if (!s) return false;
  return s.closing ??= (async () => {
    for (const turn of s.turns.values()) turn.cancelled = true;
    await s.ready.catch(() => {});
    await cancel(s).catch(() => {});
    if (!s.dead) {
      try { await request(s, 'session/close', { sessionId: s.sessionId }, 2000); }
      finally { await terminate(s); }
    }
    return true;
  })().catch(e => {
    if (s.dead && (e.code === -32601 || e.code === 'ETIMEDOUT')) return true;
    throw e;
  }).finally(() => { if (pool.get(s.key) === s) pool.delete(s.key); });
}

const server = net.createServer(socket => {
  socket.on('error', () => {});
  readline.createInterface({ input: socket }).once('line', async line => {
    try {
      const { method, params } = JSON.parse(line);
      const s = pool.get(params.key);
      let result;
      switch (method) {
        case 'ensure': result = await ensure(params.key); break;
        case 'prompt': result = await prompt(s, params, socket); break;
        case 'cancel': result = await cancel(s, params.turnId); break;
        case 'close': result = await close(s); break;
        case 'list': result = [...pool.values()].map(info); break;
        case 'shutdown':
          shuttingDown = true;
          try { result = await Promise.all([...pool.values()].map(close)); }
          finally { if (server.listening) server.close(); }
          break;
        default: throw new Error('unknown session command');
      }
      socket.end(JSON.stringify({ result }) + '\n');
    } catch (e) { socket.end(JSON.stringify({ error: e.message, code: e.code }) + '\n'); }
  });
});
server.on('error', e => { if (e.code !== 'EADDRINUSE') throw e; });
server.listen(endpoint(true), () => {
  const sweep = setInterval(() => {
    for (const s of pool.values()) {
      if ((s.sessionId || s.dead) && !s.turns.size && Date.now() - s.lastActivity >= ttl) Promise.resolve(close(s)).catch(() => {});
    }
    if (!pool.size && server.listening) server.close();
  }, Math.min(ttl, 5000));
  sweep.unref();
});
