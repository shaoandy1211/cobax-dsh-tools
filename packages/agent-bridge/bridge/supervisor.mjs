import { deliverWake } from './wake.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { exec, execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { dataDir } from './sessions.mjs';
import { startRun, nudgeRun, stopRun, readRun, checkWorker, isProcessAlive, appendNotice, listNotifications, launchSupervisedWorker } from './bridge.mjs';
import { active, compact, changes, tail, observe, runCost, exceeds } from './supervisor-rules.mjs';
export { compact as progressSummary } from './supervisor-rules.mjs';

const self = fileURLToPath(import.meta.url);
const dir = path.join(dataDir, 'supervisor');
const ledger = path.join(dir, 'tasks.jsonl');
const endpoint = path.join(dataDir, 'supervisor.endpoint');
const heartbeat = path.join(dataDir, 'supervisor.heartbeat');
const snapshot = id => path.join(dir, 'task-' + id, 'progress.md');
const readEndpoint = () => JSON.parse(fs.readFileSync(endpoint, 'utf8'));
const atomic = (file, data) => {
  fs.writeFileSync(file + '.tmp', data, { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
};

async function request(ep, method, args) {
  if (!isProcessAlive(ep.pid)) throw new Error('supervisor offline');
  const res = await fetch('http://127.0.0.1:' + ep.port, { method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer ' + ep.key }, body: JSON.stringify({ method, args }), signal: AbortSignal.timeout(4000) });
  const reply = await res.json();
  if (!res.ok) throw new Error(reply.error || 'supervisor request failed');
  return reply;
}

async function connect() {
  const ep = readEndpoint();
  const info = await request(ep, 'ping');
  if (ep.startedAt !== info.startedAt || ep.pid !== info.pid) throw new Error('supervisor identity mismatch');
  return { ep, info };
}
export async function ensureSupervisor() {
  try { return (await connect()).info; } catch { /* acquire the kernel lock in the child */ }
  const child = spawn(process.execPath, [self], { detached: true, windowsHide: true, stdio: 'ignore' });
  let failure;
  child.on('error', e => { failure = e; });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await sleep(80);
    if (failure) throw failure;
    try { return (await connect()).info; } catch { /* another starter may hold the lock */ }
  }
  throw new Error('supervisor failed to publish a responsive endpoint');
}
async function call(method, args) {
  await ensureSupervisor();
  return request(readEndpoint(), method, args);
}
export const supervisorStatus = () => call('status');
export const postTask = spec => call('post', spec);
export const taskReport = ({ since = 0 } = {}) => call('report', since);
export const ackTasks = cursorOrId => call('ack', cursorOrId);
export const taskProgress = id => call('progress', id);
export const pause = () => call('pause');
export const resume = () => call('resume');
export async function peekSupervisor(method = 'ping') {
  try { return await request(readEndpoint(), method); } catch { return { online: false }; }
}
export async function signalTerminal(runId) {
  try { await request(readEndpoint(), 'terminal', runId); } catch { /* offline or previous daemon */ }
}
export async function stopSupervisor() {
  let ep;
  try { ({ ep } = await connect()); } catch { return { online: false }; }
  const reply = await request(ep, 'stop');
  for (let i=0; i<80 && isProcessAlive(ep.pid); i++) await sleep(50);
  return reply;
}

function validate(s, tasks) {
  if (!s || !/^[\w-]{1,80}$/.test(s.id) || typeof s.id !== 'string') throw Error('invalid task id');
  if (!['kimi','codex','copilot','opencode'].includes(s.agent) || ![s.prompt,s.title,s.cwd].every(v => typeof v === 'string' && v.trim()))
    throw Error('expected agent, title, prompt and cwd');
  if (!path.isAbsolute(s.cwd) || !fs.statSync(s.cwd).isDirectory()) throw Error('expected absolute cwd directory');
  if ([...tasks.keys()].some(id => id.toLowerCase() === s.id.toLowerCase())) throw Error('task ids must differ beyond case');
  if (s.runId !== undefined) {
    if (typeof s.runId !== 'string' || !/^[\w-]{1,80}$/.test(s.runId)) throw Error('invalid run id');
    const r = readRun(s.runId);
    if (r.supervised || [...tasks.values()].some(t => t.spec.runId === s.runId)) throw Error('run already supervised');
    if (r.agent !== s.agent || path.relative(r.cwd,s.cwd) || s.deps?.length) throw Error('adoption requires matching agent/cwd and no deps');
  }
  for (const k of ['deps','allowedPaths','forbiddenActions','planSteps']) {
    if (s[k] !== undefined && !(Array.isArray(s[k]) && s[k].every(v => typeof v === 'string' && v.trim()))) throw Error('invalid ' + k);
  }
  for (const [k,v,min] of [['maxRetries',s.maxRetries,0],['timeoutMs',s.timeoutMs,1],['stallMs',s.stallMs,1],
    ['maxTokens',s.budget?.maxTokens,0],['maxCredits',s.budget?.maxCredits,0]]) {
    if (v !== undefined && (!Number.isFinite(v) || v < min || (k !== 'maxCredits' && !Number.isSafeInteger(v)))) throw Error('invalid ' + k);
  }
  if (s.budget && (!Object.keys(s.budget).length || Object.keys(s.budget).some(k => !['maxTokens','maxCredits'].includes(k)))) throw Error('invalid budget');
  if (s.gate) {
    if (Object.keys(s.gate).length !== 1 || !(typeof s.gate.cmd === 'string' && s.gate.cmd.trim() || typeof s.gate.regex === 'string')) throw Error('expected one gate cmd or regex');
    if ('regex' in s.gate) new RegExp(s.gate.regex);
  }
  const seen = new Set();
  function cyclic(id) {
    if (id === s.id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return tasks.get(id)?.spec.deps?.some(cyclic);
  }
  if (s.deps?.some(cyclic)) throw Error('dependency cycle');
}

async function daemon() {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = createHash('sha256').update(fs.realpathSync.native(dir)).digest('hex').slice(0, 24);
  const lock = net.createServer(s => s.destroy());
  // Named pipes and Linux abstract sockets release the single-writer lease even on hard kill.
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\bridge-supervisor-' + hash
    : process.platform === 'linux' ? '\0bridge-supervisor-' + hash : { host: '127.0.0.1', port: 30000 + parseInt(hash.slice(0,4),16) % 20000 };
  await new Promise((ok, fail) => lock.once('error', fail).listen(address, ok));
  const tasks = new Map(), busy = new Set(), dead = new Map();
  let paused = false, seq = 0, closing = false;
  function fold(e) {
    seq = e.cursor;
    if (!e.taskId) { paused = e.type === 'pause'; return; }
    if (!tasks.has(e.taskId)) tasks.set(e.taskId, {});
    Object.assign(tasks.get(e.taskId), e.patch);
  }
  function event(type, taskId, patch) {
    const e = { cursor: seq + 1, at: new Date().toISOString(), type, taskId, patch };
    fs.appendFileSync(ledger, JSON.stringify(e) + '\n', { mode: 0o600, flush: true });
    fold(e);
  }
  if (fs.existsSync(ledger)) {
    const buf = fs.readFileSync(ledger), end = buf.lastIndexOf(10) + 1;
    for (const line of buf.toString('utf8', 0, end).split('\n').filter(Boolean)) fold(JSON.parse(line));
    if (buf.length > end) fs.truncateSync(ledger, end);
  }
  const history = listNotifications({ limit: Infinity }).filter(n => n.kind === 'supervisor');
  const notices = new Set(history.map(n => n.signature));
  const unread = new Set(history.filter(n => !n.read).map(n => n.signature));
  function notify(t) {
    const signature = t.spec.id + ':' + t.reason;
    if (!notices.has(signature)) {
      appendNotice({ kind: 'supervisor', at: new Date().toISOString(), signature, reason: t.reason, taskId: t.spec.id,
        runId: t.runId || 'task-' + t.spec.id, status: t.status, preview: t.report });
      notices.add(signature); unread.add(signature);
    }
    if (t.acked && unread.has(signature)) {
      appendNotice({at:new Date().toISOString(),ack:[signature]});
      unread.delete(signature);
    }
  }
  async function wakeTask(t) {
    if (t.wake || !(t.spec.wakeRequested || t.spec.originSessionId)) return;
    let r;
    if (t.runId) { try { r = readRun(t.runId); } catch { /* ledger is evidence */ } }
    const wake = await deliverWake({ ...t.spec, runId: t.runId, taskId: t.spec.id,
      status: t.status === 'done' ? 'completed' : ['failed','timeout','stopped'].includes(t.reason) ? 'failed' : 'blocked',
      summary: t.summary || t.reason, file: r && fs.existsSync(r.resultFile) ? r.resultFile : ledger, startedAt: t.startedAt || t.endedAt, endedAt: t.endedAt });
    event('wake', t.spec.id, { wake });
  }
  function finish(t, status, reason, result = '') {
    const evidence = t.runId ? path.join(dataDir, 'runs', t.runId, status === 'done' ? 'result.md' : 'record.json') : ledger;
    const report = [t.spec.id + ' · ' + status + ' · ' + compact(result || t.lastEvidence || reason), 'Evidence ' + evidence,
      'Risk ' + (status === 'done' ? 'none observed' : reason) + ' · ' + (status === 'done' ? 'ack' : 'Review evidence before retry, revise or abandon')].join('\n');
    event(status, t.spec.id, { status, reason, report, summary: compact(result || t.lastEvidence || reason), endedAt: new Date().toISOString(), reportCursor: seq + 1, intent: null });
    notify(t);
    return wakeTask(t);
  }
  function reserve(t, type, reason, baseline = t.baseline) {
    const intent = { id: randomUUID(), parent: t.runId, type, reason, previous:t.spent };
    const nudges = type === 'nudge' ? [...(t.nudges || []), reason] : t.nudges || [];
    event(type, t.spec.id, { intent, baseline, nudges, status: 'dispatching', retries: (t.retries || 0) + Number(type === 'retry') });
  }
  async function dispatch(t) {
    const { spec: s, intent: i } = t;
    const existing = path.join(dataDir, 'runs', i.id, 'record.json');
    if (!fs.existsSync(existing)) {
      const opts = { runId: i.id, runMode: 'async', supervised: true };
      if (s.budget) opts.beforeStart = (next,promptBytes) => {
        const spent = {tokens:0,credits:0,...i.previous};
        if (i.parent) {
          const prev = readRun(i.parent);
          const cost = runCost(prev,fs.statSync(prev.promptFile).size,fs.statSync(prev.outputFile,{throwIfNoEntry:false})?.size ?? 0);
          spent.tokens += cost.tokens; spent.credits += cost.credits;
        }
        event('budget-check',s.id,{spent});
        if (exceeds(s.budget,spent,runCost(next,promptBytes,0))) throw Error('budget');
      };
      if (i.type === 'nudge') {
        const instruction = i.reason === 'drift-scope' ? 'Stay within allowed paths ' + JSON.stringify(s.allowedPaths)
          : i.reason === 'gate' ? 'Review your result and satisfy the original acceptance gate ' + JSON.stringify(s.gate)
          : 'Resume the original task and report concrete progress.';
        await nudgeRun(i.parent, instruction, opts);
      } else await startRun({ mode:i.parent ? readRun(i.parent).mode : undefined, agent:s.agent, model:s.model, effort:s.effort, prompt:[s.prompt,
        s.allowedPaths && 'Allowed paths: ' + JSON.stringify(s.allowedPaths), s.planSteps && 'Plan: ' + JSON.stringify(s.planSteps)].filter(Boolean).join('\n'),
        cwd:s.cwd, title:s.title, taskId:s.id, wakeRequested:s.wakeRequested, originSessionId:s.originSessionId,
        timeoutMs:s.timeoutMs, parentId:i.parent }, opts);
    }
    const r = readRun(i.id);
    dead.delete(s.id);
    event('attach', s.id, { runId:i.id, status:'running', intent:null, progress:null, promptBytes:fs.statSync(r.promptFile).size });
  }
  async function inspect(t) {
    const s = t.spec, id = s.id;
    const gitState = async () => {
      try { return await changes(s.cwd); } catch (e) {
        if (s.allowedPaths) throw Error('cannot verify allowedPaths using Git');
        return { files:{}, stat:'' };
      }
    };
    if (t.status === 'pending') {
      if (s.deps?.some(d => tasks.get(d)?.status === 'blocked')) return finish(t,'blocked','dependency');
      if (paused || s.deps?.some(d => tasks.get(d)?.status !== 'done')) return;
      const baseline = (await gitState()).files;
      if (s.runId) event('attach',id,{baseline,runId:s.runId,status:'running',retries:0,nudges:[]});
      else reserve(t, 'start', 'dependencies ready', baseline);
    }
    if (t.intent) {
      if (!paused) await dispatch(t);
      else if (t.intent.type === 'nudge') stopRun(t.intent.parent);
      return;
    }
    let observed;
    try { observed = readRun(t.runId); }
    catch { if (!t.unavailable) event('unavailable',id,{unavailable:true}); return; }
    if (t.unavailable) event('available',id,{unavailable:false});
    if (observed.supervised && observed.status === 'queued' && !fs.existsSync(observed.promptFile + '.claimed')
        && Date.now() - Date.parse(observed.startedAt) > 10000) await launchSupervisedWorker(observed.id);
    const { record:r, count } = await checkWorker(observed, dead.get(id) || 0);
    dead.set(id,count);
    if (t.stopReason) {
      if (active(r.status)) { stopRun(r.id); return; }
      return finish(t,'blocked',t.stopReason);
    }
    const { progress:p, reason, evidence } = observe(t,r,tail(r.outputFile),await gitState());
    if (JSON.stringify(p) !== JSON.stringify(t.progress)) {
      fs.mkdirSync(path.dirname(snapshot(id)), {recursive:true});
      atomic(snapshot(id), [r.status + ' · ' + p.detail, 'Files ' + p.files.map(f => compact(f)).join(', '),
        'Diff ' + p.diff, 'Error ' + p.error, 'Milestone ' + p.milestone].join('\n') + '\n');
      event('progress',id,{progress:p});
    }
    function block(why) {
      if (!active(r.status)) return finish(t,'blocked',why);
      event('stop',id,{stopReason:why});
      stopRun(r.id);
    }
    if (reason) {
      if (['forbidden-action','budget','loop'].includes(reason)) return block(reason);
      if (r.status === 'stopped') return finish(t,'blocked','stopped');
      if (!t.nudges.includes(reason)) {
        event(reason,id,{lastEvidence:evidence});
        reserve(t,'nudge',reason);
        return;
      }
      if (reason === 'stall' || !active(r.status)) return block(reason);
    }
    if (active(r.status)) return;
    if (r.status !== 'completed') {
      if (['failed','timeout'].includes(r.status) && t.retries < (s.maxRetries ?? 1)) reserve(t,'retry',r.status);
      else await finish(t,'blocked',r.status,r.error);
      return;
    }
    const result = fs.readFileSync(r.resultFile,'utf8');
    if (s.gate && t.status !== 'review') event('review',id,{status:'review'});
    let pass = true;
    if (s.gate?.cmd) {
      try { await promisify(exec)(s.gate.cmd,{ cwd:s.cwd, timeout:30000, windowsHide:true }); } catch { pass = false; }
    } else if (s.gate) {
      const check = "process.exit(new RegExp(process.argv[1]).test(require('node:fs').readFileSync(process.argv[2],'utf8')) ? 0 : 1)";
      try { await promisify(execFile)(process.execPath,['-e',check,'--',s.gate.regex,r.resultFile],{timeout:5000,windowsHide:true}); }
      catch { pass = false; }
    }
    if (s.gate) event('gate',id,{gatePassed:pass});
    if (pass) await finish(t,'done','completed',result);
    else if (!t.nudges.includes('gate')) reserve(t,'nudge','gate');
    else await finish(t,'blocked','gate');
  }
  const signalled = new Set();
  function tick(only) {
    for (const [id,t] of tasks) {
      if ((only && only !== id) || closing || busy.has(id)) continue;
      if (t.report) {
        notify(t);
        if (!t.wake && (t.spec.wakeRequested || t.spec.originSessionId)) {
          busy.add(id);
          wakeTask(t).catch(e => console.warn('[agent-bridge] wake receipt unavailable:', e.code || e.name))
            .finally(() => busy.delete(id));
        }
        continue;
      }
      busy.add(id);
      inspect(t).catch(e => {
        const msg = compact(e.message);
        let bound;
        for (const candidate of [t.intent?.id, t.runId].filter(Boolean)) {
          try { bound = readRun(candidate); break; } catch { /* unbound dispatch */ }
        }
        if (bound && active(bound.status)) {
          event('stop',id,{runId:bound.id,stopReason:msg,intent:null});
          stopRun(bound.id);
        } else return finish(t,'blocked',msg);
      }).finally(() => {
        busy.delete(id);
        if (signalled.delete(id)) tick(id);
      });
    }
  }
  const key = randomUUID(), startedAt = new Date().toISOString();
  const info = () => ({ online:true, paused, pid:process.pid, startedAt });
  const view = t => ({ id:t.spec.id, title:compact(t.spec.title), status:t.status, unavailable:!!t.unavailable, runId:t.runId, retries:t.retries || 0,
    workState:t.report ? 'result_available' : t.intent?.parent ? 'recovering' : t.status === 'pending' && t.spec.deps?.length ? 'waiting_for_children' : 'working' });
  function handle(method,args) {
    switch (method) {
      case 'terminal': {
        const t = [...tasks.values()].find(t => !t.report && (t.runId === args || t.intent?.id === args));
        if (t) {
          if (busy.has(t.spec.id)) signalled.add(t.spec.id);
          else setImmediate(() => tick(t.spec.id));
        }
        return { ok:true };
      }
      case 'ping': return info();
      case 'status': return { ...info(), tasks:Array.from(tasks.values(),view) };
      case 'post': {
        if (tasks.has(args?.id)) return view(tasks.get(args.id));
        validate(args,tasks);
        event('post',args.id,{spec:args,status:'pending',startedAt:new Date().toISOString()});
        setImmediate(() => tick(args.id));
        return view(tasks.get(args.id));
      }
      case 'progress': {
        if (args && !tasks.has(args)) throw Error('unknown task');
        const selected = args ? [tasks.get(args)] : Array.from(tasks.values()).filter(t => !t.report);
        return { ...info(), progress:selected.filter(t => t.progress).map(t => ({taskId:t.spec.id,...t.progress})) };
      }
      case 'report': {
        if (!Number.isSafeInteger(args) || args < 0) throw Error('invalid cursor');
        const rows = [...tasks.values()].filter(t => !t.acked && t.reportCursor > args).sort((a,b) => a.reportCursor-b.reportCursor);
        const page = rows.slice(0,6);
        return { cursor:page.at(-1)?.reportCursor ?? args, more:rows.length > page.length, reports:page.map(t => t.report) };
      }
      case 'ack': {
        if (typeof args === 'string' ? !tasks.has(args) : !Number.isSafeInteger(args) || args < 0 || args > seq) throw Error('invalid task or cursor');
        let acknowledged = 0;
        for (const [id,t] of tasks) if (t.report && !t.acked && (id === args || t.reportCursor <= (typeof args === 'number' ? args : 0))) {
          event('ack',id,{acked:true}); notify(t); acknowledged++;
        }
        return { acknowledged };
      }
      case 'pause': case 'resume': event(method,null,{}); return info();
      case 'stop': closing = true; setTimeout(() => process.exit(0),80); return { stopping:true };
      default: throw Error('unknown method');
    }
  }
  const server = http.createServer(async (req,res) => {
    res.setHeader('content-type','application/json');
    try {
      if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + key) { res.writeHead(403); return res.end('{}'); }
      req.setEncoding('utf8');
      let body = '';
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 256*1024) throw Error('request too large'); }
      const {method,args} = JSON.parse(body);
      res.end(JSON.stringify(handle(method,args)));
    } catch (e) { res.writeHead(400); res.end(JSON.stringify({error:compact(e.message)})); }
  });
  await new Promise((ok,fail) => server.once('error',fail).listen(0,'127.0.0.1',ok));
  atomic(endpoint,JSON.stringify({port:server.address().port,pid:process.pid,startedAt,key}));
  const beat = () => atomic(heartbeat,JSON.stringify({pid:process.pid,at:new Date().toISOString()}));
  beat(); setInterval(beat,15000);
  tick(); setInterval(tick,5000);
}
if (process.argv[1] && path.resolve(process.argv[1]) === self) daemon().catch(e => {
  if (e.code !== 'EADDRINUSE') { console.error(compact(e.message)); process.exitCode = 1; }
});
