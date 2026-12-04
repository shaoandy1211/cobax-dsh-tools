import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const dataDir = path.resolve(process.env.DSH_AGENT_BRIDGE_HOME || process.env.AGENT_BRIDGE_DATA_DIR || path.join(os.homedir(), '.dsh-agent-bridge'));

export function sessionKey({ agent, cwd = process.cwd(), model = null }) {
  if (!['kimi', 'copilot', 'opencode'].includes(agent)) throw new Error('unsupported ACP agent: ' + agent);
  const dir = fs.realpathSync.native(path.resolve(cwd));
  return JSON.stringify([agent, process.platform === 'win32' ? dir.toLowerCase() : dir, model || null]);
}

// The private data directory supplies an unguessable, user-scoped pipe name.
// Publish its random component atomically even when two workers start together.
export function endpoint(create = false) {
  if (process.platform !== 'win32') {
    if (create) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    return path.join(dataDir, 'sessions.sock');
  }
  const file = path.join(dataDir, 'sessions.endpoint');
  if (create && !fs.existsSync(file)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = file + '.' + crypto.randomUUID();
    fs.writeFileSync(tmp, crypto.randomUUID(), { mode: 0o600 });
    try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    finally { fs.unlinkSync(tmp); }
  }
  return '\\\\.\\pipe\\dsh-agent-bridge-' + fs.readFileSync(file, 'utf8');
}

function connect(address) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(address);
    socket.once('error', reject);
    socket.once('connect', () => resolve(socket));
  });
}

async function call(method, params, onEvent) {
  const start = method === 'ensure';
  let socket;
  try { socket = await connect(endpoint(start)); }
  catch (e) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(e.code)) throw e;
    if (!start) {
      if (method === 'list' || method === 'shutdown') return [];
      if (method === 'cancel' || method === 'close') return false;
      throw new Error('session host is offline');
    }
    const child = spawn(process.execPath, [fileURLToPath(new URL('./session-host.mjs', import.meta.url))], {
      detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, AGENT_BRIDGE_DATA_DIR: dataDir },
    });
    let launchError;
    child.on('error', error => { launchError = error; });
    child.unref();
    for (let i = 0; i < 100 && !socket; i++) {
      await delay(50);
      if (launchError) throw launchError;
      try { socket = await connect(endpoint()); }
      catch (err) { if (!['ENOENT', 'ECONNREFUSED'].includes(err.code)) throw err; }
    }
    if (!socket) throw new Error('session host did not start');
  }
  // Never replay a request after a successful connection: a prompt may already be running.
  return new Promise((resolve, reject) => {
    const events = [];
    socket.on('error', reject);
    socket.on('close', () => reject(new Error('session host disconnected')));
    readline.createInterface({ input: socket }).on('line', line => {
      try {
        const msg = JSON.parse(line);
        if ('event' in msg) { events.push(msg.event); onEvent?.(msg.event); return; }
        if (msg.error) throw Object.assign(new Error(msg.error), { code: msg.code });
        resolve(method === 'prompt' ? { ...msg.result, events } : msg.result);
      } catch (e) { reject(e); }
      socket.destroy();
    });
    socket.write(JSON.stringify({ method, params }) + '\n');
  });
}

export function ensureSession(spec) { return call('ensure', { key: sessionKey(spec) }); }
export function promptSession(key, text, { onEvent, timeoutMs, turnId, mode } = {}) {
  return call('prompt', { key, text, timeoutMs, turnId, mode }, onEvent);
}
export function cancelSession(key, turnId) { return call('cancel', { key, turnId }); }
export function closeSession(key) { return call('close', { key }); }
export function listSessions() { return call('list', {}); }
export function shutdownAll() { return call('shutdown', {}); }
