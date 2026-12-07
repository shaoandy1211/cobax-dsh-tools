import { registry, resolveProvider, cliInvocation, recentStats, preferences, protectOutput } from './providers.mjs';
import { chatCompletion, jsonlOutput } from './generic.mjs';
import { runNative } from './native.mjs';
import { spawn } from 'node:child_process';
import { deliverWake, validateWakeTarget } from './wake.mjs';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { append, runs, tasks, state, notices, acknowledged, ledger, logView } from './state.mjs';
import { compact, exceeds, runCost } from './supervisor-rules.mjs';
import { sessionKey, dataDir as DATA_DIR } from './paths.mjs';
import { ensureSession, promptSession, cancelSession } from './sessions.mjs';

const HOME = os.homedir();
const RUNS_DIR = path.join(DATA_DIR, 'runs');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const CATALOG_FILE = path.join(CACHE_DIR, 'models.json');

const version = '0.7.1';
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

function builtinStatus() {
  const agents = {};
  try { const c = findCopilot(); agents.copilot = { ok: true, version: c.version }; } catch (e) { agents.copilot = { ok: false, error: e.message }; }
  const codex = findCodex(); agents.codex = codex && fs.existsSync(codex.path) ? { ok: true, path: codex.path } : { ok: false, error: 'not found' };
  const kimi = findKimi(); agents.kimi = kimi ? { ok: true, path: kimi.path } : { ok: false, error: 'not found' };
  const oc = findOpencode(); agents.opencode = oc ? { ok: true, path: oc.path } : { ok: false, error: 'not found' };
  return agents;
}

export function agentStatus() {
  const status = builtinStatus();
  const { entries, error } = registry();
  for (const p of entries.values()) {
    if (p.type !== 'builtin') status[p.id] = { ok:p.available, error:p.reason };
  }
  if (error) status.configError = error;
  return status;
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
  const catalog = {
    copilot,
    codex: staticCatalog('codex'),
    kimi: staticCatalog('kimi'),
    opencode: staticCatalog('opencode'),
  };
  const status = builtinStatus();
  const { entries, error:configError } = registry();
  const history = [...runs.values()];
  for (const p of entries.values()) {
    const entry = catalog[p.id] ?? { models:p.models.map(id => ({id})) };
    catalog[p.id] = { ...entry, id:p.id, type:p.type, capabilities:p.capabilities, modelMeta:p.modelMeta ?? {},
      available:status[p.id]?.ok ?? p.available, reason:status[p.id]?.error ?? p.reason ?? null,
      stats:recentStats(history.filter(r => r.agent === p.id)) };
  }
  if (configError) catalog.configError = configError;
  if (error) catalog.copilotDiscoveryError = error;
  return Object.assign(catalog, preferences());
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
  const record = runs.get(id);
  if (!record) throw Error('run not found: ' + id);
  return record;
}
function writeRun(id, patch, fields = {}) {
  append({ type: 'run', runId: id, patch: { ...patch, updatedAt: new Date().toISOString() }, ...fields });
  return readRun(id);
}
function listRuns({ limit = 120 } = {}) {
  return [...runs.values()].sort((a,b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0,limit);
}

/** Build the Aerial-style run tree: roots with nested children, newest first. */
export function runTree({ includeFinishedHours = 24 } = {}) {
  const runs = listRuns({ limit: Infinity });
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

const running = new Map();
const pools = new Map();
function poolFor(agent) {
  if (!pools.has(agent)) pools.set(agent,{used:0,waiting:new Map()});
  return pools.get(agent);
}
function releaseSlot(agent) {
  const pool = poolFor(agent);
  pool.used--;
  if (pool.used >= (scheduling.providerLimits[agent] ?? scheduling.maxProviderRuns)) return;
  let first;
  for (const waiter of pool.waiting.values()) {
    if (!first || waiter.order < first.order) first = waiter;
  }
  first?.launch();
}
let scheduling;
export function configureScheduling(config) { scheduling = config; }

// Each provider owns its own FIFO. Acquiring a slot and recording dispatch are
// synchronous, so competing RPCs cannot both claim the last slot.
function scheduleRun(record, provider) {
  const { id, agent } = record;
  const pool = poolFor(agent);
  const limit = scheduling.providerLimits[agent] ?? scheduling.maxProviderRuns;
  const abort = new AbortController();
  const {promise:done,resolve,reject} = Promise.withResolvers();
  const detached = Promise.withResolvers();
  running.set(id,{abort,done,detach:detached.resolve});
  let timer;
  function dequeue() {
    pool.waiting.delete(id);
    clearTimeout(timer);
    abort.signal.removeEventListener('abort',cancel);
  }
  function settle(work, acquired) {
    Promise.race([work,detached.promise]).finally(() => {
      running.delete(id);
      if (acquired) releaseSlot(agent);
    }).then(resolve,reject);
  }
  function end(status,error) {
    dequeue();
    settle(finishRun(id,{status,error,queueWaitMs:Date.now()-Date.parse(record.queuedAt)}),false);
  }
  function cancel() { end('stopped','stopped while queued'); }
  function launch() {
    dequeue();
    const wait = Date.now()-Date.parse(record.queuedAt);
    pool.used++;
    const work = async () => {
      const rejectLaunch = (status,error) => finishRun(id,{status,error,queueWaitMs:wait});
      if (Date.now() >= record.queueDeadline) return rejectLaunch('timeout','provider queue timeout');
      const task = record.supervised ? tasks.get(record.taskId) : undefined;
      if (task?.stopReason || task?.report) return rejectLaunch('stopped',task.stopReason || 'task closed');
      const spent = {tokens:0,credits:0};
      for (const attempt of task?.attemptIds || []) {
        const r = runs.get(attempt);
        if (!r) continue;
        if (r.stale) return rejectLaunch('stopped','stale sibling');
        if (task.spec.budget) {
          const c = runCost(r,r.promptBytes ?? fs.statSync(r.promptFile).size,r.outputBytes || 0);
          spent.tokens += c.tokens; spent.credits += c.credits;
        }
      }
      if (exceeds(task?.spec.budget,null,spent)) return rejectLaunch('stopped','budget');
      const prompt = fs.readFileSync(record.promptFile,'utf8');
      return executeRun({...record,prompt},{abort,provider,timeoutMs:Math.max(1,record.executionDeadline-Date.now()),queueWaitMs:wait});
    };
    settle(work().catch(e => {
      if (readRun(id).endedAt) throw e;
      return finishRun(id,{status:'failed',error:compact(e.message),queueWaitMs:wait});
    }),true);
  }
  if (pool.used < limit) launch();
  else {
    if (!record.providerQueued) writeRun(id,{providerQueued:true});
    pool.waiting.set(id,{launch,order:record.queueOrder});
    abort.signal.addEventListener('abort',cancel,{once:true});
    timer = setTimeout(() => end('timeout','provider queue timeout'),Math.max(1,record.queueDeadline-Date.now()));
  }
  return done;
}
let terminalListener;
export function onTerminal(listener) { terminalListener = listener; }

export async function startRun(spec, { runId, supervised = false, recordUnavailable = false, beforeStart } = {}) {
  validateWakeTarget(spec.wakeTarget);
  const agent = spec.agent;
  const provider = resolveProvider(agent);
  if (!recordUnavailable && provider.available === false) throw Error(agent + ': ' + provider.reason);
  if (typeof spec.prompt !== 'string') throw Error('expected prompt text');
  const runMode = spec.runMode === 'sync' ? 'sync' : 'async';
  const id = runId ?? (crypto.randomUUID().slice(0, 8) + '-' + Date.now().toString(36));
  if (runId && !/^[a-f0-9-]{36}$/.test(runId)) throw new Error('invalid reserved run id');
  const dir = runDir(id);
  const catalog = spec.sessionKey || agent !== 'copilot' ? readJson(CATALOG_FILE) : await listModels().catch(() => null);
  const keyed = typeof spec.sessionKey === 'string' ? JSON.parse(spec.sessionKey) : null;
  let model = spec.model;
  if (!model) {
    if (spec.sessionKey) model = keyed?.[2] ?? null;
    else if (provider.type === 'builtin') model = defaultModel(agent,catalog);
    else model = (provider.type === 'dsh-native' && provider.model) || provider.models[0] || null;
  }
  const effort = EFFORTS.includes(spec.effort) ? spec.effort : provider.defaults?.effort ?? 'medium';
  const cwd = path.resolve(spec.cwd || keyed?.[1] || process.cwd());
  const key = spec.sessionKey && sessionKey({ agent, cwd, model });
  if (keyed && key !== spec.sessionKey) throw new Error('sessionKey does not match agent/cwd/model');
  const estimatedCredits = agent === 'copilot' ? copilotMultiplier(model, catalog) : 0;

  let depth = 0;
  const visited = new Set();
  for (let ancestor = spec.parentId; ancestor; ancestor = runs.get(ancestor)?.parentId) {
    if (visited.has(ancestor)) throw Error('cyclic run ancestry');
    visited.add(ancestor);
    depth++;
    if (provider.type === 'dsh-native') {
      if (!runs.has(ancestor)) throw Error('dsh-native requires a known parent run');
      if (runs.get(ancestor).agent === agent) throw Error('recursive dsh-native provider');
      if (depth > 2) throw Error('dsh-native maxDepth=2 exceeded');
    }
  }
  const record = {
    id,
    ...(agent === 'kimi' ? {explicitModel:spec.explicitModel ?? !!spec.model} : {}),
    ...(spec.wakeRequested || spec.originSessionId || (spec.wakeRequested !== false && spec.wakeTarget) ? { wakeRequested: true, originSessionId: spec.originSessionId || null } : {}),
    ...(spec.ownerSessionId ? {ownerSessionId:spec.ownerSessionId} : {}),
    ...(spec.wakeTarget ? {wakeTarget:spec.wakeTarget} : {}),
    ...(spec.taskId ? { taskId: spec.taskId } : {}),
    ...(supervised ? { supervised: true } : {}),
    parentId: spec.parentId || null,
    depth,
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
  const timeoutMs = spec.timeoutMs ?? (runMode === 'async' ? Number(process.env.AGENT_BRIDGE_RUN_TIMEOUT_MS || 3600000) : 900000);
  const queued = Date.now();
  Object.assign(record,{queuedAt:new Date(queued).toISOString(),promptBytes:Buffer.byteLength(spec.prompt),
    queueOrder:(supervised && tasks.get(record.taskId)?.postCursor) || state.cursor+1,executionDeadline:queued+timeoutMs,
    queueDeadline:queued+Math.min(scheduling.queueTimeoutMs,timeoutMs)});
  writeRun(id, record);
  const done = scheduleRun(record,provider);
  if (runMode === 'sync') return { runId: id, ...await done, record: readRun(id) };
  done.catch(e => console.error('[agent-bridge] run persistence failed:', e.code || e.name));
  return { runId:id, status:readRun(id).status, model, effort, estimatedCredits, record:readRun(id) };
}

export async function waitRun(id, { timeoutMs = 300000 } = {}) {
  const record = readRun(id), live = running.get(id);
  if (!live) return record;
  let timer;
  try {
    return await Promise.race([live.done.then(() => readRun(id)), new Promise(resolve => {
      timer = setTimeout(() => resolve({ ...readRun(id), timedOut: true }), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
export function failStalledRun(id) { running.get(id)?.abort.abort('stall'); }
export function stopRun(id) {
  const record = readRun(id), live = running.get(id);
  if (!live || record.endedAt) return { ...record, stopped:false, reason:'not running' };
  live.abort.abort();
  return { ...record, stopRequested:true };
}

export async function nudgeRun(id, instructions, options = {}) {
  if (typeof instructions !== 'string' || !instructions.trim()) throw new Error('missing nudge instructions');
  let original = readRun(id);
  if (['queued', 'running'].includes(original.status)) {
    stopRun(id);
    original = await waitRun(id, { timeoutMs: 60_000, pollMs: 100 });
    if (original.timedOut && !original.endedAt) throw new Error('original run has not stopped');
  }
  const brief = fs.readFileSync(original.promptFile, 'utf8');
  const prompt = brief + '\n\n此前方向有误，改为：' + instructions.trim();
  const run = await startRun({ ...original, parentId: id, depth: original.depth + 1, prompt, runMode: options.runMode ?? 'sync' }, options);
  if (options.runMode === 'async') return run;
  return { ...run, finalText: fs.existsSync(run.record.resultFile) ? fs.readFileSync(run.record.resultFile, 'utf8') : '' };
}

export function appendNotice(row) { append({ type:'notify', patch:row }); }
export function listNotifications({ unreadOnly = false, limit = 100 } = {}) {
  const wasRead = n => acknowledged.has(n.kind === 'supervisor' ? n.signature : n.runId);
  return [...notices].reverse().filter(n => !unreadOnly || !wasRead(n))
    .slice(0, Math.max(0, limit)).map(n => {
      const t = tasks.get(n.taskId), r = runs.get(n.runId);
      const originSessionId = t?.spec.originSessionId ?? r?.originSessionId ?? null;
      return {...n,source:'bridge',originSessionId,ownerSessionId:t?.ownerSessionId ?? r?.ownerSessionId ?? originSessionId,read:wasRead(n)};
    });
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
  if (readRun(id).endedAt) return readRun(id);
  const at = new Date().toISOString();
  const { agent, title, supervised } = readRun(id);
  const resultChars = result.length;
  const notice = { at, runId:id, agent, title, status:patch.status, resultChars, preview:(result || patch.error || '').slice(0,240) };
  const r = writeRun(id, { ...patch, endedAt:at, resultChars, resultSummary:compact(result || patch.error) }, supervised ? {} : { notice });
  terminalListener?.(id);
  if (!supervised && r.wakeRequested) return wakeRun(r, result);
  return r;
}
async function wakeRun(r, result) {
  const wake = await deliverWake({ ...r, runId:r.id, file:fs.existsSync(r.resultFile) ? r.resultFile : ledger,
    status:r.status === 'completed' ? 'completed' : 'failed', summary:result || r.error },ids => writeRun(r.id,{wakeRecipients:ids}));
  return writeRun(r.id, { wake }, { type:'wake' });
}
export const drainingRuns = () => [...running.values()].map(live => live.done);

export const recoveringWakes = new Set();
function trackRecovery(id, work) {
  recoveringWakes.add(id);
  work.catch(e => console.error('[agent-bridge] recovery:',e.code || e.name))
    .finally(() => recoveringWakes.delete(id));
}

const gone = {status:'failed', stale:true, orphanPidAlive:false, error:'stale: child process gone'};

export function sweepStaleRuns(startup = false) {
  for (const r of runs.values()) {
    if (r.status !== 'running' && !(startup && r.status === 'queued' && !r.queueDeadline)) continue;
    const live = running.get(r.id);
    const pid = r.workerPid || r.pid;
    if (live && !pid) continue; // HTTP and pre-spawn setup have no worker PID.
    const child = live?.child;
    const alive = !(child && (child.exitCode !== null || child.signalCode !== null)) && isProcessAlive(pid);
    if (alive && live) {
      // Supervisor owns its nudge policy. Shared ACP turns may also wait for a sibling.
      if (r.supervised || !child || live.abort.signal.aborted) continue;
      const disconnected = child.stdout.destroyed && child.stderr.destroyed;
      if (r.sessionKey && !disconnected) continue;
      if (disconnected) live.disconnectedAt ??= Date.now();
      const cutoff = Date.now() - (disconnected ? 300000 : 900000);
      const last = Math.max(live.disconnectedAt || 0,Date.parse(r.lastOutputAt || r.startedAt));
      if (last <= cutoff && (fs.statSync(r.outputFile,{throwIfNoEntry:false})?.mtimeMs || 0) <= cutoff) {
        if (r.sessionKey) child.kill('SIGKILL'); // All turns on this disconnected transport lose the session.
        live.abort.abort(disconnected ? 'disconnected' : 'stall');
      }
      continue;
    }
    let patch = alive ? {...gone,orphanPidAlive:true,error:'daemon restarted; live PID has no recoverable pipe'} : gone;
    if (!alive && live?.abort.signal.aborted) {
      const reason = live.abort.signal.reason;
      patch = reason === 'disconnected' ? {...gone,error:'stale: output pipes disconnected'}
        : reason === 'stall' ? {status:'failed',error:'stall'} : {status:'stopped',error:'stopped by caller'};
    }
    const recovery = finishRun(r.id,patch);
    trackRecovery(r.id,recovery);
    live?.detach(recovery);
    if (!alive && child) {
      // A descendant can keep inherited handles open after the recorded worker exits.
      child.stdout.destroy();
      child.stderr.destroy();
    }
  }
}

export function recoverRuns() {
  sweepStaleRuns(true);
  const queued = [];
  for (const r of runs.values()) {
    let recovery;
    if (r.status === 'queued' && r.queueDeadline) {
      queued.push(r);
    } else if (!recoveringWakes.has(r.id) && r.wakeRequested && !r.supervised && !r.wake) {
      recovery = wakeRun(r, fs.existsSync(r.resultFile) ? fs.readFileSync(r.resultFile,'utf8') : '');
    }
    if (recovery) trackRecovery(r.id,recovery);
  }
  // Keep unowned CLI processes within the provider cap until their PID exits.
  const orphans = new Map();
  for (const r of runs.values()) {
    if (!r.stale || !r.orphanPidAlive) continue;
    if (!isProcessAlive(r.workerPid || r.pid)) { writeRun(r.id,{orphanPidAlive:false}); continue; }
    poolFor(r.agent).used++;
    orphans.set(r.id,r);
  }
  if (orphans.size) {
    const timer = setInterval(() => {
      for (const [id,r] of orphans) if (!isProcessAlive(r.workerPid || r.pid)) {
        orphans.delete(id);
        writeRun(id,{orphanPidAlive:false});
        releaseSlot(r.agent);
      }
      if (!orphans.size) clearInterval(timer);
    },250);
    timer.unref();
  }
  // Stable sort retains leaf reservation order within the same task.
  for (const r of queued.sort((a,b) => a.queueOrder-b.queueOrder)) {
    let work;
    try { work = scheduleRun(r,resolveProvider(r.agent)); }
    catch (e) { work = finishRun(r.id,{status:'failed',error:compact(e.message)}); }
    work.catch(e => console.error('[agent-bridge] queue recovery:',e.code || e.name));
  }
}

function runProcess(command, args, { cwd, input, timeoutMs = 600000, env = {}, onData, onSpawn, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, DSH_AGENT_BRIDGE_WORKER: '1', ...env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    onSpawn?.(child);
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
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text; onData?.('stdout', text); });
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; onData?.('stderr', text); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + e.message, timedOut }); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr, timedOut }); });
    child.stdin.on('error', () => {});
    if (input !== undefined) { child.stdin.write(input); }
    child.stdin.end();
  });
}

/** True when a local pid is still alive (used to detect a crashed detached worker). */
export function isProcessAlive(pid) {
  const value = Number(pid);
  if (!Number.isFinite(value) || value <= 0) return false;
  try { process.kill(value, 0); return true } catch (e) { return e.code === 'EPERM' }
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
    return { command: found.path, args: [...(spec.explicitModel ? ['-m',model] : []),'-p', prompt], cwd };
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
async function executeRun(record, { timeoutMs, abort, provider, queueWaitMs }) {
  writeRun(record.id, { status: 'running', startedAt:new Date().toISOString(), queueWaitMs, workerPid: null });
  const stopRequested = () => abort.signal.aborted;
  const onSpawn = child => {
    running.get(record.id).child = child;
    writeRun(record.id,{pid:child.pid ?? null,workerPid:child.pid ?? null});
  };
  if (record.sessionKey) abort.signal.addEventListener('abort', () => {
    cancelSession(record.sessionKey, record.id).catch(() => {});
  }, { once:true });
  let outputBytes = 0, lastOutputAt = null, streamError;
  const protection = protectOutput(provider,persistOutput);
  const streamText = protection.feed;
  function persistOutput(text) {
    if (streamError || readRun(record.id).endedAt) return;
    try {
      fs.appendFileSync(record.outputFile, text);
      outputBytes += Buffer.byteLength(text);
      lastOutputAt = new Date().toISOString();
      writeRun(record.id, { outputBytes, lastOutputAt }, { type:'progress', text:text.slice(-131072) });
    } catch (e) {
      streamError = e;
      abort.abort();
    }
  }
  let result = '', patch, turnResult;
  try {
    fs.writeFileSync(record.outputFile, '');
    if (provider.available === false) throw Error(record.agent + ': ' + provider.reason);
    if (stopRequested()) {
      patch = { status: 'stopped', error: 'stopped by caller' };
    } else if (record.sessionKey) {
      const session = await ensureSession(record,onSpawn);
      if (session.key !== record.sessionKey) throw new Error('sessionKey mismatch');
      writeRun(record.id, { sessionId: session.sessionId, pid:session.pid, workerPid:session.pid });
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
    } else if (provider.type === 'dsh-native') {
      ({ result, patch } = await runNative(provider, record, { timeoutMs, signal:abort.signal, streamText,
        onSpawn }));
    } else if (provider.type === 'generic-http') {
      ({ result, patch } = await chatCompletion(provider, record, { signal:abort.signal, timeoutMs, streamText }));
    } else {
      const generic = provider.type === 'generic-cli';
      const parser = generic && provider.output === 'jsonl' ? jsonlOutput(streamText) : null;
      const invocation = generic ? cliInvocation(provider, record) : buildInvocation(record);
      const res = await runProcess(invocation.command, invocation.args, {
        cwd: record.cwd, input: invocation.input, env:{...invocation.env,DSH_BRIDGE_PARENT_RUN:record.id}, timeoutMs, signal: abort.signal,
        onSpawn,
        onData: (channel, text) => {
          if (generic && channel === 'stderr') return;
          if (parser) parser.feed(text);
          else streamText(text);
        },
      });
      const parsed = parser?.finish();
      result = parsed?.result ?? cleanOutput(res.stdout);
      const combined = cleanOutput(res.stdout + '\n' + res.stderr);
      if (!generic && !outputBytes && combined) streamText(combined);
      const parsedUsage = /Total usage est:\s+([\d.]+)\s+Premium request/i.exec(combined) ?? /AI Credits\s+([\d.]+)/i.exec(combined);
      const usage = generic ? parsed?.usage ?? null : parsedUsage ? { [/AI Credits/i.test(combined) ? 'aiCredits' : 'premiumRequests']: Number(parsedUsage[1]) } : null;
      const status = res.timedOut ? 'timeout' : abort.signal.aborted ? 'stopped' : res.code !== 0 || parsed?.error ? 'failed' : 'completed';
      patch = { status, exitCode: res.code, timedOut: res.timedOut, usage,
        error: status === 'completed' ? null : generic ? parsed?.error || (res.code ? 'CLI exit ' + res.code : status) : cleanOutput(res.stderr).slice(0, 2000) || status };
      if ((res.signal || process.platform === 'win32' && res.code === 0xffffffff) && !stopRequested() && !res.timedOut) patch = {...gone};
    }
  } catch (e) {
    const timedOut = e.code === 'ETIMEDOUT';
    patch = { status: timedOut ? 'timeout' : 'failed', timedOut, error: e.message };
  }
  if (readRun(record.id).endedAt) return readRun(record.id);
  if (abort.signal.reason === 'stall') patch = {status:'failed',error:'stall'};
  if (abort.signal.reason === 'disconnected') patch = {...gone,error:'stale: output pipes disconnected'};
  protection.flush();
  result = protection.mask(result);
  if (patch.error) {
    patch.error = protection.mask(patch.error);
    if (provider.type === 'dsh-native') patch.error = compact(patch.error);
  }
  if (patch.usage) patch.usage = JSON.parse(JSON.stringify(patch.usage, (_,v) => typeof v === 'string' ? protection.mask(v) : v));
  try { fs.writeFileSync(record.resultFile, result, 'utf8'); } catch (e) { streamError ??= e; }
  if (streamError) patch = { status:'failed', error:'run storage: ' + streamError.message };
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

export function dockState(includeFinishedHours = 24) {
  const runs = listRuns({ limit:Infinity })
  const cutoff = Date.now() - includeFinishedHours * 3600_000
  const live = runs
    .filter((run) => run.status === 'running' || run.status === 'queued')
    .sort((a, b) => Date.parse(a.startedAt || 0) - Date.parse(b.startedAt || 0))
  const finished = runs
    .filter((run) => run.status !== 'running' && run.status !== 'queued')
    .filter((run) => !run.endedAt || Date.parse(run.endedAt) >= cutoff)
    .sort((a, b) => Date.parse(b.endedAt || b.startedAt || 0) - Date.parse(a.endedAt || a.startedAt || 0))
  return {
    live:live.map(r => {
      const lastLine = compact(logView(r).lines.at(-1));
      return { ...r, lastLine, progress:tasks.get(r.taskId)?.progress?.detail || lastLine || 'Waiting for output' };
    }),
    finished,
    summary: {
      active: live.length,
      completed: runs.filter((run) => run.status === 'completed').length,
      failed: runs.filter((run) => run.status === 'failed' || run.status === 'timeout').length,
      aiCredits: Math.round(runs.reduce((sum, run) => sum + (run.usage?.aiCredits || 0), 0) * 100) / 100,
      estimatedCredits: Math.round(runs.reduce((sum, run) => sum + (run.estimatedCredits || 0), 0) * 100) / 100,
    },
    generatedAt: new Date().toISOString(),
  }
}

export function tailRun(args) {
  const record = readRun(args?.runId)
  const maxLines = Math.max(1, Math.min(200, Number(args?.lines) || 40))
  const pidAlive = record.pid ? (() => {
    try { process.kill(Number(record.pid), 0); return true } catch { return false }
  })() : null
  let tail = '<output not available yet>'
  try {
    const text = fs.readFileSync(record.outputFile, 'utf8')
    const lines = text.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim().length > 0)
    tail = lines.slice(-maxLines).join('\n')
  } catch { /* keep placeholder */ }
  const started = record.startedAt ? Date.parse(record.startedAt) : NaN
  const ended = record.endedAt ? Date.parse(record.endedAt) : Date.now()
  const elapsed = Number.isFinite(started) ? ((ended - started) / 60000).toFixed(1) + ' min' : '?'
  let result = ''
  try { result = fs.readFileSync(record.resultFile, 'utf8').trim() } catch { /* no result yet */ }
  const stale = record.status === 'running' && pidAlive === false
  return [
    `run ${record.id} · ${record.agent}${record.model ? ' · ' + record.model : ''} · ${record.status} · ${elapsed} elapsed`
      + (record.outputBytes !== undefined ? ` · ${record.outputBytes} bytes streamed` : '')
      + (record.lastOutputAt ? ` · last output ${record.lastOutputAt}` : ''),
    `title: ${record.title ?? '-'} · cwd: ${record.cwd ?? '-'} · pid: ${record.pid ?? '-'}${pidAlive === true ? ' (alive)' : pidAlive === false ? ' (not alive)' : ''}`,
    stale ? 'STALE: run status is running but its worker pid is gone — awaiting the daemon stale sweep.' : '',
    result ? `result (${result.length} chars):\n${result.length > 4000 ? result.slice(0, 4000) + '\n…[truncated]' : result}` : '',
    `--- output tail (${maxLines} lines) ---`,
    tail,
  ].filter(Boolean).join('\n')

}
export async function steerRun(args) {
  const record = readRun(args?.runId)
  if (record.status !== 'running' && record.status !== 'queued') {
    return { error: 'run is not running; start a fresh agent_run instead', record }
  }
  let originalPrompt = ''
  try { originalPrompt = fs.readFileSync(record.promptFile, 'utf8') } catch { /* fall back to empty */ }
  const stopped = stopRun(args.runId)
  const settled = await waitRun(args.runId, { timeoutMs:60000 })
  if (!settled.endedAt) throw Error('original run has not stopped')
  const prompt = [
    originalPrompt,
    '',
    '## 监督纠偏指令（Lead 中途追加，必须优先遵守）',
    String(args.extraInstructions ?? ''),
  ].join('\n')
  const started = await startRun({
    agent: record.agent,
    model: record.model ?? undefined,
    explicitModel:record.explicitModel ?? false,
    effort: record.effort ?? undefined,
    cwd: record.cwd ?? undefined,
    title: args?.title ?? record.title ?? undefined,
    ownerSessionId:record.ownerSessionId, wakeTarget:record.wakeTarget, wakeRequested: record.wakeRequested, originSessionId: record.originSessionId,
    parentId: record.parentId ?? undefined,
    prompt,
    runMode: 'async',
  })
  return { stopped, newRunId: started.runId, record: started.record }

}
export function resultText(runId) {
  try {
    const record = readRun(runId)
    const text = fs.readFileSync(record.resultFile, 'utf8')
    return text.length > 12000 ? text.slice(0, 12000) + '\n…[truncated]' : text
  } catch (error) {
    return `<result unavailable: ${error?.message ?? String(error)}>`
  }
}
