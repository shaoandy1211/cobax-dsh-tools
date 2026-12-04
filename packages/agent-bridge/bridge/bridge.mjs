#!/usr/bin/env node
/**
 * dsh-agent-bridge — standalone multi-agent bridge.
 *
 * Layer 1 of the two-layer plan:
 *   - Layer 1 (this package): drivers, model discovery, run records, run tree, MCP server, CLI.
 *   - Layer 2 (DSH plugin): thin host tools that call this module.
 *
 * Design mirrors Nodex orchestration:
 *   any agent can lead / help, each delegation is an isolated run with a task brief,
 *   results return to the delegator, a run tree backs an Aerial-style view.
 */
import { spawn } from 'node:child_process';
import { deliverWake } from './wake.mjs';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sessionKey, ensureSession, promptSession, cancelSession, dataDir as DATA_DIR } from './sessions.mjs';

const workerFile = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const HOME = os.homedir();
const RUNS_DIR = path.join(DATA_DIR, 'runs');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const CATALOG_FILE = path.join(CACHE_DIR, 'models.json');

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];

// ---------------------------------------------------------------------------
// Binary discovery
// ---------------------------------------------------------------------------

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function copilotInstallCandidates() {
  const found = [];
  if (process.env.COPILOT_LOADER) found.push(process.env.COPILOT_LOADER);
  const nvmRoot = path.join(HOME, 'AppData', 'Roaming', 'nvm');
  if (fs.existsSync(nvmRoot)) {
    for (const name of fs.readdirSync(nvmRoot)) {
      const loader = path.join(nvmRoot, name, 'node_modules', '@github', 'copilot', 'npm-loader.js');
      if (fs.existsSync(loader)) found.push(loader);
    }
  }
  found.push(path.join(path.dirname(process.execPath), 'node_modules', '@github', 'copilot', 'npm-loader.js'));
  const out = [];
  for (const loader of found) {
    if (!fs.existsSync(loader)) continue;
    const pkgFile = path.join(path.dirname(loader), 'package.json');
    const pkg = readJson(pkgFile) || {};
    out.push({ loader, version: pkg.version || '0.0.0' });
  }
  out.sort((a, b) => compareVersions(b.version, a.version));
  return out;
}

function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Resolve the newest GitHub Copilot CLI install (needs >= 1.0.100 for the full model catalog). */
export function findCopilot() {
  const candidates = copilotInstallCandidates();
  if (candidates.length === 0) throw new Error('copilot CLI not found (set COPILOT_LOADER)');
  const payload = path.join(path.dirname(candidates[0].loader), 'node_modules', '@github', 'copilot-win32-x64', 'copilot.exe');
  return { ...candidates[0], payload: fs.existsSync(payload) ? payload : null };
}

export function findCodex() {
  if (process.env.CODEX_BIN) return { path: process.env.CODEX_BIN };
  const dir = path.join(HOME, '.vscode', 'extensions');
  const hits = [];
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith('openai.chatgpt-')) continue;
      const exe = path.join(dir, name, 'bin', 'windows-x86_64', 'codex.exe');
      if (fs.existsSync(exe)) hits.push({ exe, mtime: fs.statSync(exe).mtimeMs });
    }
  }
  hits.sort((a, b) => b.mtime - a.mtime);
  if (hits[0]) return { path: hits[0].exe };
  const onPath = path.join(HOME, '.local', 'bin', 'codex.exe');
  return fs.existsSync(onPath) ? { path: onPath } : null;
}

export function findKimi() {
  const exe = process.env.KIMI_BIN || path.join(HOME, '.kimi-code', 'bin', 'kimi.exe');
  return fs.existsSync(exe) ? { path: exe } : null;
}

export function findOpencode() {
  const exe = process.env.OPENCODE_BIN || path.join(HOME, '.opencode', 'bin', 'opencode.exe');
  return fs.existsSync(exe) ? { path: exe } : null;
}

export function agentStatus() {
  const agents = {};
  try { const c = findCopilot(); agents.copilot = { ok: true, version: c.version }; } catch (e) { agents.copilot = { ok: false, error: e.message }; }
  const codex = findCodex(); agents.codex = codex ? { ok: true, path: codex.path } : { ok: false, error: 'not found' };
  const kimi = findKimi(); agents.kimi = kimi ? { ok: true, path: kimi.path } : { ok: false, error: 'not found' };
  const oc = findOpencode(); agents.opencode = oc ? { ok: true, path: oc.path } : { ok: false, error: 'not found' };
  return agents;
}

// ---------------------------------------------------------------------------
// Copilot ACP model discovery
// ---------------------------------------------------------------------------

function spawnCopilotAcp(loader) {
  return spawn(process.execPath, [loader, '--acp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1' },
  });
}

export function acpClient(child, timeoutMs, { onUpdate, onRequest } = {}) {
  const pending = new Map();
  let closed = false;
  let nextId = 1;
  const send = msg => {
    if (!closed && !child.stdin.destroyed) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  };
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method) {
      if (msg.id !== undefined) {
        try {
          const result = onRequest?.(msg.method, msg.params);
          if (result !== undefined) send({ id: msg.id, result });
          else send({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
        } catch { send({ id: msg.id, error: { code: -32603, message: 'Client request failed' } }); }
      } else if (msg.method === 'session/update') onUpdate?.(msg.params);
    } else if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const disconnect = () => {
    closed = true;
    for (const [, resolve] of pending) resolve({ __closed: true });
    pending.clear();
  };
  child.on('error', disconnect);
  child.on('close', disconnect);
  child.stdin.on('error', disconnect);
  child.stderr.resume();
  return {
    notify(method, params) { send({ method, params }); },
    request(method, params, timeout = timeoutMs) {
      if (closed) return Promise.resolve({ __closed: true });
      const id = nextId++;
      return new Promise((resolve) => {
        const timer = setTimeout(() => { pending.delete(id); resolve({ __timeout: true }); }, timeout);
        pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        try { send({ id, method, params }); } catch { disconnect(); }
      });
    },
  };
}

/** Spawn `copilot --acp`, handshake, return the real model catalog and session config. */
export async function discoverCopilotModels({ timeoutMs = 45000 } = {}) {
  const copilot = findCopilot();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const child = spawnCopilotAcp(copilot.loader);
  const client = acpClient(child, timeoutMs);
  try {
    await new Promise((r) => setTimeout(r, 1800));
    const init = await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      clientInfo: { name: 'dsh-agent-bridge', version },
    }, timeoutMs);
    if (init.__timeout || init.__closed || init.error) throw new Error('copilot ACP initialize failed: ' + JSON.stringify(init).slice(0, 300));
    const session = await client.request('session/new', { cwd: DATA_DIR, mcpServers: [] }, timeoutMs);
    if (session.__timeout || session.__closed || session.error) throw new Error('copilot ACP session/new failed: ' + JSON.stringify(session).slice(0, 300));
    const result = session.result || {};
    const models = (result.models?.availableModels || []).map((m) => ({
      id: m.modelId,
      name: m.name,
      multiplier: parseMultiplier(m._meta?.copilotUsage),
      priceCategory: m._meta?.copilotPriceCategory ?? null,
      enabled: m._meta?.copilotEnablement !== 'disabled',
    }));
    return {
      agent: 'copilot',
      agentVersion: init.result?.agentInfo?.version ?? 'unknown',
      models,
      currentModel: result.models?.currentModelId ?? null,
      modes: (result.modes?.availableModes || []).map((m) => ({ id: m.id, name: m.name, description: m.description })),
      configOptions: (result.configOptions || []).map((o) => ({ id: o.id, category: o.category ?? null, currentValue: o.currentValue, optionCount: (o.options || []).length })),
      discoveredAt: new Date().toISOString(),
    };
  } finally {
    try { child.kill(); } catch {}
  }
}

function parseMultiplier(usage) {
  if (typeof usage !== 'string') return 1;
  const n = parseFloat(usage);
  return Number.isFinite(n) ? n : 1;
}

/** Static catalogs for CLI agents that do not expose discovery. */
export function staticCatalog(agent) {
  if (agent === 'codex') {
    return {
      agent: 'codex',
      models: [
        { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', multiplier: 1 },
        { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', multiplier: 1 },
        { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', multiplier: 1 },
      ],
      note: 'Codex CLI native default is used when model is omitted.',
    };
  }
  if (agent === 'kimi') {
    return { agent: 'kimi', models: [{ id: 'kimi-code/k3', name: 'Kimi K3', multiplier: 1 }], note: 'Kimi Code default model.' };
  }
  if (agent === 'opencode') {
    return { agent: 'opencode', models: [{ id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash (free)', multiplier: 0 }] };
  }
  throw new Error('unknown agent: ' + agent);
}

/** Aggregate model catalog; Copilot is discovered live and cached for an hour. */
export async function listModels({ refresh = false } = {}) {
  const cached = readJson(CATALOG_FILE);
  const fresh = cached && Date.now() - Date.parse(cached.copilot?.discoveredAt ?? 0) < 3600_000;
  let copilot = cached?.copilot ?? null;
  let error = null;
  if (refresh || !fresh) {
    try {
      copilot = await discoverCopilotModels();
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(CATALOG_FILE, JSON.stringify({ copilot }, null, 2));
    } catch (e) {
      error = e.message;
      if (!copilot) copilot = { agent: 'copilot', models: [], discoveryError: error };
    }
  }
  return {
    copilot,
    codex: staticCatalog('codex'),
    kimi: staticCatalog('kimi'),
    opencode: staticCatalog('opencode'),
    ...(error ? { copilotDiscoveryError: error } : {}),
  };
}

/** Resolve default model for an agent. */
export function defaultModel(agent, catalog) {
  if (agent === 'copilot') return catalog?.copilot?.currentModel || 'gpt-5.3-codex';
  if (agent === 'codex') return null;
  if (agent === 'kimi') return 'kimi-code/k3';
  if (agent === 'opencode') return 'opencode/deepseek-v4.1-flash-free';
  throw new Error('unknown agent: ' + agent);
}

/** Look up the Copilot premium-request multiplier for a model id. */
function copilotMultiplier(model, catalog) {
  const entry = catalog?.copilot?.models?.find((m) => m.id === model);
  return entry?.multiplier ?? 1;
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

function runDir(id) { return path.join(RUNS_DIR, id); }

export function readRun(id) {
  const record = readJson(path.join(runDir(id), 'record.json'));
  if (!record) throw new Error('run not found: ' + id);
  return record;
}

export function writeRun(id, patch) {
  const dir = runDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'record.json');
  const current = readJson(file) || {};
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
  const tmp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, file);
  return next;
}

export function listRuns({ limit = 120 } = {}) {
  if (!fs.existsSync(RUNS_DIR)) return [];
  const runs = [];
  for (const name of fs.readdirSync(RUNS_DIR)) {
    const record = readJson(path.join(RUNS_DIR, name, 'record.json'));
    if (record) runs.push(record);
  }
  runs.sort((a, b) => Date.parse(b.startedAt || 0) - Date.parse(a.startedAt || 0));
  return runs.slice(0, limit);
}

/** Build the Aerial-style run tree: roots with nested children, newest first. */
export function runTree({ includeFinishedHours = 24 } = {}) {
  const runs = listRuns({ limit: 500 });
  const byId = new Map(runs.map((r) => [r.id, { ...r, children: [] }]));
  const roots = [];
  const cutoff = Date.now() - includeFinishedHours * 3600_000;
  for (const r of byId.values()) {
    const parent = r.parentId ? byId.get(r.parentId) : null;
    if (parent) parent.children.push(r);
    else if (r.status === 'running' || !r.endedAt || Date.parse(r.endedAt) >= cutoff) roots.push(r);
  }
  const sortTree = (nodes) => {
    nodes.sort((a, b) => (a.status === 'running' ? -1 : 0) - (b.status === 'running' ? -1 : 0) || Date.parse(a.startedAt) - Date.parse(b.startedAt));
    for (const n of nodes) sortTree(n.children);
  };
  sortTree(roots);
  const summary = {
    active: runs.filter((r) => r.status === 'running').length,
    completed: runs.filter((r) => r.status === 'completed').length,
    failed: runs.filter((r) => r.status === 'failed').length,
    totalCredits: runs.reduce((sum, r) => sum + (r.estimatedCredits || 0), 0),
  };
  return { roots, summary };
}

// A journaled dispatch must survive the daemon exiting between spawn and the first worker write.
export async function launchSupervisedWorker(id) {
  const child = spawn(process.execPath, [workerFile, '--run', id], {
    detached: true, windowsHide: true, stdio: 'ignore',
  });
  await new Promise((ok, fail) => child.once('spawn', ok).once('error', fail));
  child.unref();
}

/** Create a run, either inline (sync) or as a detached worker (async). */
export async function startRun(spec, { runId, supervised = false, beforeStart } = {}) {
  const agent = spec.agent;
  const runMode = spec.runMode === 'sync' ? 'sync' : 'async';
  const id = runId ?? (crypto.randomUUID().slice(0, 8) + '-' + Date.now().toString(36));
  if (runId && !/^[a-f0-9-]{36}$/.test(runId)) throw new Error('invalid reserved run id');
  const dir = runDir(id);
  const catalog = spec.sessionKey || agent !== 'copilot' ? readJson(CATALOG_FILE) : await listModels().catch(() => null);
  const keyed = typeof spec.sessionKey === 'string' ? JSON.parse(spec.sessionKey) : null;
  const model = spec.model || (spec.sessionKey ? keyed?.[2] ?? null : defaultModel(agent, catalog));
  const effort = EFFORTS.includes(spec.effort) ? spec.effort : 'medium';
  const cwd = path.resolve(spec.cwd || keyed?.[1] || process.cwd());
  const key = spec.sessionKey && sessionKey({ agent, cwd, model });
  if (keyed && key !== spec.sessionKey) throw new Error('sessionKey does not match agent/cwd/model');
  const estimatedCredits = agent === 'copilot' ? copilotMultiplier(model, catalog) : 0;

  const record = {
    id,
    ...(spec.wakeRequested || spec.originSessionId ? { wakeRequested: true, originSessionId: spec.originSessionId || null } : {}),
    ...(spec.taskId ? { taskId: spec.taskId } : {}),
    ...(supervised ? { supervised: true } : {}),
    parentId: spec.parentId || null,
    depth: Number(spec.depth ?? 0),
    agent,
    model,
    effort,
    mode: spec.mode === 'plan' ? 'plan' : 'agent',
    cwd,
    ...(key ? { sessionKey: key } : {}),
    stopFile: path.join(dir, 'stop.requested'),
    ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    title: spec.title || spec.prompt.replace(/\s+/g, ' ').slice(0, 60),
    promptFile: path.join(dir, 'prompt.md'),
    outputFile: path.join(dir, 'output.log'),
    resultFile: path.join(dir, 'result.md'),
    status: 'queued',
    startedAt: new Date().toISOString(),
    endedAt: null,
    estimatedCredits,
    usage: null,
    error: null,
    pid: null,
  };
  beforeStart?.(record, Buffer.byteLength(spec.prompt));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(record.promptFile, spec.prompt, 'utf8');
  writeRun(id, record);

  if (runMode === 'sync') {
    const result = await executeRun({ ...record, prompt: spec.prompt }, { timeoutMs: spec.timeoutMs });
    return { runId: id, ...result, record: readRun(id) };
  }

  if (supervised) {
    await launchSupervisedWorker(id);
    return { runId:id, record:readRun(id) };
  }

  const child = spawn(process.execPath, [workerFile, '--run', id], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
    env: { ...process.env },
  });
  try {
    await new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', code => reject(new Error('worker exited before startup: ' + code)));
    });
    writeRun(id, { pid: child.pid, workerPid: child.pid, status: 'running' });
    await new Promise((resolve, reject) => child.send('start', e => e ? reject(e) : resolve()));
  } catch (e) {
    const record = await finishRun(id, { status: 'failed', error: e.message });
    return { runId: id, ...record, record };
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
  return { runId: id, status: 'running', model, effort, estimatedCredits, record: readRun(id) };
}

export async function checkWorker(record, deadChecks) {
  const missing = record.status === 'running' && record.pid && !isProcessAlive(record.pid);
  const abandoned = record.status === 'queued' && !record.pid && Date.now() - Date.parse(record.startedAt) > 30_000;
  const count = missing || abandoned ? deadChecks + 1 : 0;
  if (count >= 3) record = await finishRun(record.id, { status: 'failed', endedAt: new Date().toISOString(), error: 'stale worker: three failed liveness checks' });
  return { record, count };
}

/** Poll a run until it reaches a terminal state or the timeout expires. */
export async function waitRun(id, { timeoutMs = 300000, pollMs = 800 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let deadChecks = 0;
  for (;;) {
    const { record, count } = await checkWorker(readRun(id), deadChecks);
    deadChecks = count;
    if (record.status !== 'running' && record.status !== 'queued') return record;
    if (Date.now() >= deadline) return { ...record, timedOut: true };
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export function stopRun(id) {
  const record = readRun(id);
  if (!['running', 'queued'].includes(record.status)) return { ...record, stopped: false, reason: 'not running' };
  if (record.stopFile && (record.supervised || record.wakeRequested || record.sessionKey || !record.workerPid)) {
    fs.writeFileSync(record.stopFile, '');
    return { ...record, stopRequested: true };
  }
  if (record.pid) {
    try { spawn('taskkill', ['/PID', String(record.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  }
  return writeRun(id, { status: 'stopped', endedAt: new Date().toISOString(), error: 'stopped by caller' });
}

export async function nudgeRun(id, instructions, options = {}) {
  if (typeof instructions !== 'string' || !instructions.trim()) throw new Error('missing nudge instructions');
  let original = readRun(id);
  if (['queued', 'running'].includes(original.status)) {
    if (original.stopFile) fs.writeFileSync(original.stopFile, '');
    else stopRun(id);
    original = await waitRun(id, { timeoutMs: 60_000, pollMs: 100 });
    if (original.timedOut && !original.endedAt) throw new Error('original run has not stopped');
  }
  const brief = fs.readFileSync(original.promptFile, 'utf8');
  const prompt = brief + '\n\n此前方向有误，改为：' + instructions.trim();
  const run = await startRun({ ...original, parentId: id, depth: original.depth + 1, prompt, runMode: options.runMode ?? 'sync' }, options);
  if (options.runMode === 'async') return run;
  return { ...run, finalText: fs.existsSync(run.record.resultFile) ? fs.readFileSync(run.record.resultFile, 'utf8') : '' };
}

const inboxFile = path.join(DATA_DIR, 'notifications.jsonl');

export function appendNotice(row) {
  fs.appendFileSync(inboxFile, JSON.stringify(row) + '\n', { mode: 0o600 });
}

export function listNotifications({ unreadOnly = false, limit = 100 } = {}) {
  if (!fs.existsSync(inboxFile)) return [];
  const seen = new Set(), notices = [];
  const lines = fs.readFileSync(inboxFile, 'utf8').split('\n');
  lines.pop(); // Only consume complete records from concurrent appenders.
  for (const line of lines) {
    const row = JSON.parse(line);
    if (row.ack) for (const id of row.ack) seen.add(id);
    else notices.push(row);
  }
  const wasRead = n => seen.has(n.kind === 'supervisor' ? n.signature : n.runId);
  return notices.reverse().filter(n => !unreadOnly || !wasRead(n))
    .slice(0, Math.max(0, limit)).map(n => ({ ...n, read: wasRead(n) }));
}

export function ackNotifications(id) {
  if (!id) throw new Error('expected runId or all');
  const ids = listNotifications({ unreadOnly: true, limit: Infinity })
    .filter(n => id === 'all' || id === n.runId || id === n.signature)
    .map(n => n.kind === 'supervisor' ? n.signature : n.runId);
  if (ids.length) appendNotice({ at: new Date().toISOString(), ack: ids });
  return { acknowledged: ids.length };
}

export async function finishRun(id, patch, result = '') {
  const at = new Date().toISOString();
  const { agent, title, supervised } = readRun(id);
  const resultChars = result.length;
  // waitRun consumers can poll the inbox as soon as they see the terminal record.
  if (!supervised) appendNotice({ at, runId: id, agent, title, status: patch.status, resultChars, preview: (result || patch.error || '').slice(0, 240) });
  const r = writeRun(id, { ...patch, endedAt: at, resultChars });
  if (supervised) {
    // Notify the existing daemon as soon as the record is visible. Its periodic
    // recovery scan still handles missed signals and old workers.
    const { signalTerminal } = await import('./supervisor.mjs');
    await signalTerminal(id);
  } else if (r.wakeRequested || r.originSessionId) {
    const wake = await deliverWake({ ...r, runId: id, file: fs.existsSync(r.resultFile) ? r.resultFile : path.join(runDir(id), 'record.json'),
      status: r.status === 'completed' ? 'completed' : 'failed', summary: result || r.error });
    return writeRun(id, { wake });
  }
  return r;
}

// ---------------------------------------------------------------------------
// Execution (used by both sync mode and the worker)
// ---------------------------------------------------------------------------

function runProcess(command, args, { cwd, input, timeoutMs = 600000, env = {}, onData, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const kill = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        const fallback = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
        killer.on('error', fallback);
        killer.on('close', code => { if (code !== 0) fallback(); });
      } else child.kill('SIGKILL');
    };
    signal?.addEventListener('abort', kill, { once: true });
    child.once('close', () => signal?.removeEventListener('abort', kill));
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    child.stdout.on('data', (d) => { const text = d.toString(); stdout += text; if (onData) onData('stdout', text); });
    child.stderr.on('data', (d) => { const text = d.toString(); stderr += text; if (onData) onData('stderr', text); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + e.message, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
    child.stdin.on('error', () => {});
    if (input !== undefined) { child.stdin.write(input); }
    child.stdin.end();
  });
}

/** True when a local pid is still alive (used to detect a crashed detached worker). */
export function isProcessAlive(pid) {
  const value = Number(pid);
  if (!Number.isFinite(value) || value <= 0) return false;
  try { process.kill(value, 0); return true } catch { return false }
}

function buildInvocation(spec) {
  const { agent, model, effort, cwd, prompt, mode } = spec;
  if (agent === 'copilot') {
    const copilot = findCopilot();
    const grants = spec.supervised ? [] : ['--allow-all-tools', '--allow-all-paths', '--allow-all-urls'];
    const args = [copilot.loader, '-p', prompt, ...grants, '--effort', effort, '--log-level', 'error'];
    if (model) args.push('--model', model);
    if (cwd) args.push('--add-dir', cwd);
    return { command: process.execPath, args, cwd };
  }
  if (agent === 'codex') {
    const found = findCodex();
    if (!found) throw new Error('codex CLI not found');
    const args = ['exec', '-C', cwd, '-s', 'workspace-write', '--skip-git-repo-check'];
    if (['high', 'xhigh'].includes(effort)) args.push('-c', `model_reasoning_effort="${effort}"`);
    if (model) args.push('-m', model);
    args.push('-');
    return { command: found.path, args, input: prompt, cwd };
  }
  if (agent === 'kimi') {
    const found = findKimi();
    if (!found) throw new Error('kimi CLI not found');
    return { command: found.path, args: ['-p', prompt], cwd };
  }
  if (agent === 'opencode') {
    const found = findOpencode();
    if (!found) throw new Error('opencode CLI not found');
    const args = ['run'];
    if (mode === 'plan') args.push('--agent', 'plan');
    if (model) args.push('-m', model);
    args.push(prompt);
    return { command: found.path, args, cwd };
  }
  throw new Error('unknown agent: ' + agent);
}

const ANSI = /\u001b\[[0-9;]*m/g;

function cleanOutput(text) {
  return text.replace(ANSI, '').replace(/\r\n/g, '\n').trim();
}

/** Execute one run and persist its output and terminal record. */
export async function executeRun(record, { timeoutMs = 900000 } = {}) {
  writeRun(record.id, { status: 'running', pid: process.pid, updatedAt: new Date().toISOString() });
  const stopRequested = () => record.stopFile && fs.existsSync(record.stopFile);
  const abort = new AbortController();
  let cancelling = false;
  const monitor = setInterval(async () => {
    if (cancelling || !stopRequested()) return;
    if (!record.sessionKey) { abort.abort(); return; }
    cancelling = true;
    try { cancelling = await cancelSession(record.sessionKey, record.id); } catch { cancelling = false; }
  }, 150);
  const stream = fs.createWriteStream(record.outputFile, { flags: 'w' });
  let outputBytes = 0;
  let lastOutputAt = null;
  const streamText = (text) => {
    try { stream.write(text) } catch { /* keep the child running even if the log write fails */ }
    outputBytes += Buffer.byteLength(text);
    lastOutputAt = new Date().toISOString();
  };
  const heartbeat = setInterval(() => {
    writeRun(record.id, { updatedAt: new Date().toISOString(), outputBytes, lastOutputAt, pid: process.pid });
  }, 15000);
  let result = '', patch, turnResult;
  try {
    if (stopRequested()) {
      patch = { status: 'stopped', error: 'stopped by caller' };
    } else if (record.sessionKey) {
      const session = await ensureSession(record);
      if (session.key !== record.sessionKey) throw new Error('sessionKey mismatch');
      writeRun(record.id, { sessionId: session.sessionId });
      if (stopRequested()) patch = { status: 'stopped', error: 'stopped by caller' };
      else {
        const turn = await promptSession(session.key, record.prompt, {
          timeoutMs, mode: record.mode, turnId: record.id,
          onEvent(e) { if (e.sessionUpdate === 'agent_message_chunk' && e.content?.type === 'text') streamText(e.content.text); },
        });
        turnResult = turn;
        result = turn.finalText;
        const status = turn.stopReason === 'end_turn' ? 'completed' : turn.stopReason === 'cancelled' ? 'stopped' : 'failed';
        patch = { status, usage: turn.usage, stopReason: turn.stopReason, error: status === 'failed' ? 'ACP stopped: ' + turn.stopReason : null };
      }
    } else {
      const invocation = buildInvocation(record);
      const res = await runProcess(invocation.command, invocation.args, {
        cwd: record.cwd, input: invocation.input, timeoutMs, signal: abort.signal,
        onData: (_streamName, text) => streamText(text),
      });
      result = cleanOutput(res.stdout);
      const combined = cleanOutput(res.stdout + '\n' + res.stderr);
      if (!outputBytes && combined) streamText(combined);
      const parsedUsage = /Total usage est:\s+([\d.]+)\s+Premium request/i.exec(combined) ?? /AI Credits\s+([\d.]+)/i.exec(combined);
      const usage = parsedUsage ? { [/AI Credits/i.test(combined) ? 'aiCredits' : 'premiumRequests']: Number(parsedUsage[1]) } : null;
      const status = res.timedOut ? 'timeout' : abort.signal.aborted ? 'stopped' : res.code !== 0 ? 'failed' : 'completed';
      patch = { status, exitCode: res.code, timedOut: res.timedOut, usage,
        error: status === 'completed' ? null : cleanOutput(res.stderr).slice(0, 2000) || status };
    }
  } catch (e) {
    const timedOut = e.code === 'ETIMEDOUT';
    patch = { status: timedOut ? 'timeout' : 'failed', timedOut, error: e.message };
  } finally {
    clearInterval(monitor);
    clearInterval(heartbeat);
    await new Promise((resolve) => { stream.end(resolve) });
  }
  fs.writeFileSync(record.resultFile, result, 'utf8');
  const finished = await finishRun(record.id, { ...patch, outputBytes, lastOutputAt }, result);
  return turnResult ? { ...finished, ...turnResult } : finished;
}

// ---------------------------------------------------------------------------
// Account usage (quota / credits per channel)
// ---------------------------------------------------------------------------

function findGh() {
  if (process.env.GH_BIN) return process.env.GH_BIN;
  const fixed = process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'GitHub CLI', 'gh.exe');
  return fixed && fs.existsSync(fixed) ? fixed : 'gh';
}

/** Copilot subscription usage via the GitHub API the VSCode client also uses. */
export async function copilotUsage() {
  const res = await runProcess(findGh(), ['api', 'copilot_internal/user'], { timeoutMs: 30000 });
  if (res.code !== 0) return { available: false, reason: (res.stderr || 'gh api failed').slice(0, 300) };
  let data;
  try { data = JSON.parse(res.stdout); } catch { return { available: false, reason: 'invalid gh response' }; }
  const premium = data?.quota_snapshots?.premium_interactions ?? null;
  return {
    available: true,
    account: data?.login ?? null,
    plan: data?.copilot_plan ?? null,
    quota: premium ? {
      used: premium.credits_used ?? null,
      remaining: premium.remaining ?? null,
      entitlement: premium.entitlement ?? null,
      overageEntitlement: premium.overage_entitlement ?? null,
      percentRemaining: premium.percent_remaining ?? null,
      overagePermitted: premium.overage_permitted ?? null,
      resetDate: data?.quota_reset_date_utc ?? data?.quota_reset_date ?? null,
    } : null,
    chat: data?.quota_snapshots?.chat ?? null,
    completions: data?.quota_snapshots?.completions ?? null,
  };
}

/** Codex account rate limits via the Codex app-server JSON-RPC protocol. */
export async function codexUsage({ timeoutMs = 45000 } = {}) {
  const found = findCodex();
  if (!found) return { available: false, reason: 'codex CLI not found' };
  return new Promise((resolve) => {
    const child = spawn(found.path, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const pending = new Map();
    let nextId = 1;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => finish({ available: false, reason: 'app-server timeout' }), timeoutMs);
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    });
    child.on('error', (error) => finish({ available: false, reason: error.message }));
    const send = (message) => { try { child.stdin.write(JSON.stringify(message) + '\n'); } catch {} };
    const request = (method, params) => new Promise((res) => {
      const id = nextId++;
      pending.set(id, res);
      send({ jsonrpc: '2.0', id, method, params });
    });
    (async () => {
      try {
        const init = await request('initialize', {
          clientInfo: { name: 'dsh-agent-bridge', title: 'DSH Agent Bridge', version },
          capabilities: { experimentalApi: false, requestAttestation: false },
        });
        if (init.error) return finish({ available: false, reason: 'initialize: ' + init.error.message });
        send({ jsonrpc: '2.0', method: 'initialized' });
        const usage = await request('account/rateLimits/read', {});
        if (usage.error) return finish({ available: false, reason: usage.error.message });
        const result = usage.result ?? {};
        const snapshot = result.rateLimits ?? {};
        finish({
          available: true,
          planType: snapshot.planType ?? null,
          primary: snapshot.primary ?? null,
          secondary: snapshot.secondary ?? null,
          credits: snapshot.credits ?? null,
          limitId: snapshot.limitId ?? null,
          byLimitId: result.rateLimitsByLimitId ?? null,
          resetCredits: result.rateLimitResetCredits ?? null,
        });
      } catch (error) {
        finish({ available: false, reason: error?.message ?? String(error) });
      }
    })();
  });
}

/** Kimi Code usage: the subscription quota API is not published; report login health. */
export async function kimiUsage() {
  const credentials = readJson(path.join(HOME, '.kimi-code', 'credentials', 'kimi-code.json'));
  if (!credentials?.access_token) {
    return {
      available: false,
      loginState: 'missing',
      user: null,
      quota: null,
      reason: 'Kimi 未登录：运行一次 `kimi login`',
    };
  }
  const expiresAt = Number(credentials.expires_at ?? 0);
  const expired = expiresAt > 0 && expiresAt * 1000 < Date.now();
  return {
    available: true,
    loginState: expired ? 'expired' : 'active',
    user: null,
    quota: null,
    data: expired
      ? '登录有效 · 访问令牌已过期（跑任意一次 Kimi 任务会自动续期）'
      : '登录有效 · 访问令牌有效',
  };
}

/** Remaining quota for every metered channel, collected independently. */
export async function accountUsage() {
  const safe = async (fn) => {
    try { return await fn(); } catch (error) { return { available: false, reason: error?.message ?? String(error) }; }
  };
  const [copilot, codex, kimi] = await Promise.all([
    safe(() => copilotUsage()),
    safe(() => codexUsage()),
    safe(() => kimiUsage()),
  ]);
  return { generatedAt: new Date().toISOString(), copilot, codex, kimi };
}

// ---------------------------------------------------------------------------
// MCP server (stdio, newline-delimited JSON-RPC)
// ---------------------------------------------------------------------------

const MCP_TOOLS = [
  {
    name: 'agent_models',
    description: 'List available agents and their models, including Copilot premium-request multipliers. Use before choosing a model for agent_run.',
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean', description: 'Re-discover the Copilot model catalog instead of using the one-hour cache.' } } },
  },
  {
    name: 'agent_run',
    description: 'Delegate one self-contained task to another agent (copilot | codex | kimi | opencode) in its own isolated run. Async runs return a runId immediately; results are written to the run record.',
    inputSchema: {
      type: 'object',
      required: ['agent', 'prompt'],
      properties: {
        agent: { type: 'string', enum: ['copilot', 'codex', 'kimi', 'opencode'] },
        prompt: { type: 'string', description: 'Complete self-contained task brief. The child sees only this text.' },
        model: { type: 'string', description: 'Model id from agent_models. Omit for the agent default.' },
        effort: { type: 'string', enum: EFFORTS, description: 'Reasoning effort. Default medium.' },
        cwd: { type: 'string', description: 'Absolute working directory for the child.' },
        mode: { type: 'string', enum: ['agent', 'plan'], description: 'plan makes opencode read-only.' },
        async: { type: 'boolean', description: 'Default true. false blocks until the run finishes and returns its result.' },
        parentId: { type: 'string', description: 'Run id of the delegator, for the Aerial-style run tree.' },
        title: { type: 'string', description: 'Short human title for the run tree.' },
      },
    },
  },
  {
    name: 'agent_usage',
    description: 'Read remaining account quota/credits for every metered channel: Copilot subscription premium-interaction credits, Codex ChatGPT usage windows, and Kimi Code (best effort). Read-only.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'agent_status',
    description: 'Read one run record by id, including status, usage, error and file paths.',
    inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } },
  },
  {
    name: 'agent_wait',
    description: 'Wait for a run to finish (or reach the timeout) and return its terminal record.',
    inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' }, timeoutMs: { type: 'number' } } },
  },
  {
    name: 'agent_tree',
    description: 'Aerial-style view of all runs: roots with nested children, live statuses and a credit summary.',
    inputSchema: { type: 'object', properties: { includeFinishedHours: { type: 'number' } } },
  },
  {
    name: 'agent_stop',
    description: 'Stop a running run by id.',
    inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } },
  },
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'agent_models':
      return listModels({ refresh: !!args.refresh });
    case 'agent_usage':
      return accountUsage();
    case 'agent_run': {
      const { async = true, ...rest } = args;
      const result = await startRun({ ...rest, wakeRequested: false, originSessionId: null, runMode: async ? 'async' : 'sync' });
      return result;
    }
    case 'agent_status':
      return readRun(args.runId);
    case 'agent_wait':
      return waitRun(args.runId, { timeoutMs: args.timeoutMs ?? 300000 });
    case 'agent_tree':
      return runTree({ includeFinishedHours: args.includeFinishedHours ?? 24 });
    case 'agent_stop':
      return stopRun(args.runId);
    default:
      throw new Error('unknown tool: ' + name);
  }
}

export function runMcpServer() {
  const rl = readline.createInterface({ input: process.stdin });
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let request;
    try { request = JSON.parse(line); } catch { return; }
    const { id, method, params } = request;
    try {
      let result;
      if (method === 'initialize') {
        result = {
          protocolVersion: params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'dsh-agent-bridge', version },
        };
      } else if (method === 'tools/list') {
        result = { tools: MCP_TOOLS };
      } else if (method === 'tools/call') {
        const value = await callTool(params?.name, params?.arguments || {});
        result = { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], isError: false };
      } else if (method === 'notifications/initialized' || method === 'ping') {
        if (method === 'ping') result = {};
        else return;
      } else {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } });
        return;
      }
      send({ jsonrpc: '2.0', id, result });
    } catch (e) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: e.message } });
    }
  });
}

export const version = '0.2.0';
