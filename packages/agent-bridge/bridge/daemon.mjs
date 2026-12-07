import { mergeTeam, teamRows } from './team-mirror.mjs';
import { validateMode, modes, leafLimit } from './task-spec.mjs';
import { inspectGroup, passesGate, makeTree, nodes, cancelTree, treeReport } from './task-modes.mjs';
import { deliverWake, validateWakeTarget } from './wake.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dataDir } from './paths.mjs';
import { schedulingConfig } from './scheduling.mjs';
import { controls, tasks, state, ledger, append, replay, runs, logView, wakeReceipt } from './state.mjs';
import * as runtime from './runtime.mjs';
import { listSessions, expireSessions, shutdownAll } from './sessions.mjs';
import { startRun, nudgeRun, stopRun, readRun, appendNotice, listNotifications } from './runtime.mjs';
import { active, compact, changes, observe, runCost, exceeds } from './supervisor-rules.mjs';

const self = fileURLToPath(import.meta.url);
const dir = path.join(dataDir, 'supervisor');
const endpoint = path.join(dataDir, 'daemon.endpoint');
const atomic = (file, data) => {
  fs.writeFileSync(file + '.tmp', data, { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
};

function validate(s, tasks) {
  if (!s || !/^[\w-]{1,80}$/.test(s.id) || typeof s.id !== 'string') throw Error('invalid task id');
  validateWakeTarget(s.wakeTarget);
  const leaves = validateMode(s);
  if (![s.prompt,s.title,s.cwd].every(v => typeof v === 'string' && v.trim()))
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
  const seen = new Set();
  function cyclic(id) {
    if (id === s.id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return tasks.get(id)?.spec.deps?.some(cyclic);
  }
  if (s.deps?.some(cyclic)) throw Error('dependency cycle');
  return leaves;
}

const publicMethods = new Set('agentStatus listModels accountUsage startRun waitRun readRun runTree stopRun listNotifications ackNotifications nudgeRun tailRun steerRun resultText'.split(' '));

function singleRunIds(t) {
  const spec = t.spec, ids = [t.intent?.id || t.runId || spec.runId];
  let parent = t.intent?.parent || runs.get(ids[0])?.parentId;
  while (parent && !ids.includes(parent) && (parent === spec.runId || runs.get(parent)?.taskId === spec.id)) {
    ids.unshift(parent);
    parent = runs.get(parent)?.parentId;
  }
  return ids;
}

function identity(t) {
  const originSessionId = t.spec.originSessionId ?? null;
  return {source:'bridge',originSessionId,ownerSessionId:t.ownerSessionId ?? originSessionId,paused:!!t.paused};
}

// Project only display fields. Never read result files during a dock poll.
function dockTask(t) {
  const spec = t.spec, mode = spec.mode || 'single';
  const elapsedMs = Math.max(0,(Date.parse(t.endedAt) || Date.now())-(Date.parse(t.startedAt) || Date.now()));
  const timing = {...identity(t),elapsedMs,admittedAt:t.admittedAt ?? null,startedAt:t.startedAt,endedAt:t.endedAt,spent:t.spent,budget:spec.budget};
  if (t.tree && mode !== 'single') {
    function project(n,i) {
      const run = runs.get(n.runId);
      return {...n,step:i+1,runId:run?.id || null,model:run?.model || n.model,
        status:active(n.status) && active(run?.status) ? run.status : n.status,
        durationMs:n.status === 'running' ? Date.now()-n.startedAt : n.durationMs,
        elapsedMs:n.durationMs,progress:compact(n.progress?.detail),children:n.children.map(project)};
    }
    const tree = project(t.tree,0);
    const children = tree.children.map(c => c.reviewing ? {...c,status:'review'} : c);
    const current = children.filter(c => active(c.status) || c.status === 'review').map(c => c.step);
    const next = children.find(c => c.status === 'pending');
    return {...timing,id:spec.id,title:compact(spec.title),mode,status:t.status,tree,children,total:children.length,
      settled:children.filter(c => !['running','queued','review','pending'].includes(c.status)).length,
      currentSteps:current.length || !next || t.report ? current : [next.step],summary:compact(t.summary)};
  }
  const items = spec.steps || spec.targets || [spec];
  const singleIds = mode === 'single' ? singleRunIds(t) : [];
  const children = (mode === 'single' ? singleIds.map(() => spec) : items).map((item,i) => {
    const slot = t.slots?.[i];
    const id = mode === 'single' ? singleIds[i] : slot?.runId;
    const run = runs.get(id);
    const collected = slot && !['pending','running'].includes(slot.status);
    const awaitingGate = !t.report && !t.intent && spec.gate && run?.status === 'completed' &&
      (mode === 'single' ? i === singleIds.length-1 : mode !== 'chain' || i === items.length-1);
    const status = collected ? slot.status : awaitingGate ? 'review' : run?.status || (t.report ? 'skipped' : 'pending');
    const start = Date.parse(run?.startedAt), end = run?.endedAt ? Date.parse(run.endedAt) : Date.now();
    return {step:i+1,role:item.role || null,agent:item.agent,model:run?.model || item.model || null,
      runId:run?.id || null,status,durationMs:slot?.elapsedMs ?? (Number.isFinite(start) && Number.isFinite(end) ? Math.max(0,end-start) : null),
      progress:active(status) ? compact(slot?.progress?.detail || t.progress?.detail || logView(run).lines.at(-1)) : '',
      summary:compact(slot?.summary || run?.resultSummary || run?.error || (mode === 'single' && i === singleIds.length-1 && t.summary) || '')};
  });
  const currentSteps = children.filter(c => active(c.status) || c.status === 'review').map(c => c.step);
  const next = children.find(c => c.status === 'pending');
  const tree = t.tree ? {...t.tree} : makeTree(spec);
  if (mode === 'single' && !t.report && active(children.at(-1)?.status)) tree.status = children.at(-1).status;
  if (!t.tree) {
    tree.status = t.report ? (t.status === 'done' ? 'completed' : t.status) : t.status === 'pending' ? 'pending' : 'running';
    tree.summary = compact(t.summary);
    tree.durationMs = Math.max(0,(Date.parse(t.endedAt) || Date.now())-(Date.parse(t.startedAt) || Date.now()));
    if (mode === 'single') {
      tree.runId = children.at(-1)?.runId || null;
      tree.model = children.at(-1)?.model || tree.model;
    } else {
      for (const [i,n] of tree.children.entries()) {
        const c = children[i];
        Object.assign(n,{runId:c.runId,model:c.model,status:c.status === 'review' ? 'running' : c.status,
          durationMs:c.durationMs ?? 0,summary:c.summary});
      }
    }
  }
  return {...timing,id:spec.id,title:compact(spec.title),mode,status:t.status,tree,children,total:children.length,
    settled:children.length-currentSteps.length-children.filter(c => c.status === 'pending').length,
    currentSteps:currentSteps.length || !next || t.report ? currentSteps : [next.step],summary:compact(t.summary)};
}

async function daemon() {
  const config = schedulingConfig();
  runtime.configureScheduling(config);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = createHash('sha256').update(fs.realpathSync.native(dir)).digest('hex').slice(0, 24);
  const lock = net.createServer(s => s.destroy());
  // Named pipes and Linux abstract sockets release the single-writer lease even on hard kill.
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\bridge-supervisor-' + hash
    : process.platform === 'linux' ? '\0bridge-supervisor-' + hash : { host: '127.0.0.1', port: 30000 + parseInt(hash.slice(0,4),16) % 20000 };
  await new Promise((ok, fail) => lock.once('error', fail).listen(address, ok));
  replay();
  const busy = new Set();
  let closing = false;
  const event = (action, taskId, patch) => {
    const t = tasks.get(taskId);
    const s = patch.spec || t?.spec;
    if (s && (!s.mode || s.mode === 'single') && !t?.report && !patch.wake && action !== 'ack') {
      const n = {...(t?.tree || makeTree(s))};
      const r = runs.get(patch.runId || t?.runId || s.runId);
      n.runId = r?.id || null;
      if (r) n.startedAt = Date.parse(r.startedAt);
      n.model = r?.model || s.model || null;
      const status = patch.status || t?.status;
      n.status = patch.report ? (status === 'done' ? 'completed' : status) :
        ['pending','queued'].includes(status) ? status : 'running';
      n.durationMs = r ? Math.max(0,Date.parse(r.endedAt || new Date().toISOString())-Date.parse(r.startedAt)) : 0;
      n.summary = compact(patch.summary || r?.resultSummary || r?.error);
      if (patch.report && (r?.stale || r?.error === 'stall')) n.status = 'failed';
      patch.tree = n;
    }
    append({type:patch.report ? 'report' : action === 'wake' ? 'wake' : 'task',action,taskId,patch});
  };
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
    if (t.wake || !(t.spec.wakeRequested || t.spec.originSessionId || (t.spec.wakeRequested !== false && t.spec.wakeTarget))) return;
    let r;
    if (t.runId) { try { r = readRun(t.runId); } catch { /* ledger is evidence */ } }
    const wake = await deliverWake({ ...t.spec,wakeRecipients:t.wakeRecipients, eventId:t.postCursor ? 'task:'+t.spec.id : undefined, runId: t.runId, failures:t.failures, runIds:t.attemptIds?.filter(id => runs.has(id)) || t.slots?.filter(slot => runs.has(slot.runId)).map(slot => slot.runId), taskId: t.spec.id,
      status: t.status === 'done' ? 'completed' : t.status === 'failed' ? 'failed' : 'blocked',
      summary: t.summary || t.reason, file: t.reportFile || (r && fs.existsSync(r.resultFile) ? r.resultFile : ledger), startedAt: t.startedAt || t.endedAt, endedAt: t.endedAt },ids => event('wake-route',t.spec.id,{wakeRecipients:ids}));
    event('wake', t.spec.id, { wake });
  }
  function finish(t, status, reason, result = '') {
    const group = t.spec.mode && t.spec.mode !== 'single';
    const reportFile = (t.tree || t.slots) && path.join(dir,'task-' + t.spec.id + '.report.txt');
    const evidence = reportFile || (t.runId && status === 'done' ? readRun(t.runId).resultFile : ledger);
    const report = [t.spec.id + ' · ' + status + ' · ' + (group ? t.spec.mode + '\n' + (result || reason) : compact(result || t.lastEvidence || reason)), 'Evidence ' + evidence,
      'Risk ' + (status === 'done' ? 'none observed' : reason) + ' · ' + (status === 'done' ? 'ack' : 'Review evidence before retry, revise or abandon')].join('\n');

    const summary = group && t.tree ? compact([t.tree.status,reason,t.tree.summary].join(' | ')) : t.slots ? compact([t.spec.mode,reason,t.slots.find(slot => slot.status === 'failed')?.summary ||
      t.slots.findLast(slot => slot.status === 'completed')?.summary].filter(Boolean).join(' | ')) : compact(result || t.lastEvidence || reason);
    const r = runs.get(t.runId || t.spec.runId);
    const single = !group && {...(t.tree || makeTree(t.spec)),runId:r?.id ?? null,
      durationMs:r ? Math.max(0,Date.parse(r.endedAt || new Date().toISOString())-Date.parse(r.startedAt)) : 0,
      status:r?.stale || r?.error === 'stall' ? 'failed' : status === 'done' ? 'completed' : status,summary};
    const queue = (group ? t.attemptIds || [] : singleRunIds(t)).map(id => runs.get(id)).filter(r => r?.providerQueued)
      .map(r => [r.id,r.agent,'queued',r.queuedAt,(r.queueWaitMs ?? 0)+'ms',r.status].join(' | '));
    const finalReport = [report,...(single ? [treeReport(single)] : []),...queue].join('\n');
    const failures = [...(t.failures || [])];
    for (const n of nodes(single || t.tree || makeTree(t.spec))) {
      if (['failed','blocked'].includes(n.status) && !failures.some(f => f.nodeId === n.nodeId && f.runId === n.runId))
        failures.push({nodeId:n.nodeId,runId:n.runId,summary:n.summary});
    }
    const spent = single && {tokens:0,credits:0};
    if (spent) for (const id of singleRunIds(t)) {
      const attempt = runs.get(id);
      if (!attempt) continue;
      const bytes = fs.statSync(attempt.promptFile,{throwIfNoEntry:false})?.size ?? Buffer.byteLength(t.spec.prompt);
      const c = runCost(attempt,bytes,attempt.outputBytes || 0);
      spent.tokens += c.tokens;
      spent.credits += c.credits;
    }
    if (reportFile) atomic(reportFile,finalReport);
    event(status, t.spec.id, { ...(reportFile ? {reportFile} : {}), ...(spent ? {spent} : {}),status, reason, report:finalReport, summary, failures, endedAt: new Date().toISOString(), reportCursor: state.cursor + 1, intent: null });
    notify(t);
    return wakeTask(t);
  }
  function reserve(t, type, reason, baseline = t.baseline) {
    if ((t.dispatchCount ?? (t.retries || 0) + (t.nudges?.length || 0) + Number(!!t.runId)) >= leafLimit)
      return finish(t,'blocked','leaf run limit (8)');
    const intent = { id: randomUUID(), parent: t.runId, type, reason, previous:t.spent };
    const nudges = type === 'nudge' ? [...(t.nudges || []), reason] : t.nudges || [];
    const failures = [...(t.failures || [])];
    if (t.runId) failures.push({nodeId:'1',runId:t.runId,summary:compact(reason)});
    event(type, t.spec.id, { failures,intent, baseline, nudges, dispatchCount:(t.dispatchCount ?? Number(!!t.runId))+1,status: 'dispatching', retries: (t.retries || 0) + Number(type === 'retry') });
  }
  async function dispatch(t) {
    const { spec: s, intent: i } = t;
    if (!runs.has(i.id)) {
      if (i.parent && readRun(i.parent).stale) return finish(t,'blocked','stale');
      const opts = { runId: i.id, runMode: 'async', supervised: true };
      opts.beforeStart = (next,promptBytes) => {
        if (t.stopReason) throw Error(t.stopReason);
        if (!s.budget) return;
        const spent = {tokens:0,credits:0,...i.previous};
        if (i.parent) {
          const prev = readRun(i.parent);
          const cost = runCost(prev,fs.statSync(prev.promptFile).size,prev.outputBytes ?? 0);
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
        timeoutMs:s.timeoutMs, parentId:i.parent || s.parentId }, opts);
    }
    const r = readRun(i.id);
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
    if (t.stopReason && (!s.mode || s.mode === 'single')) {
      const ids = [t.intent?.id,t.runId,s.runId].filter(id => active(runs.get(id)?.status));
      if (!ids.length) return finish(t,'blocked',t.stopReason);
      for (const id of ids) stopRun(id);
      return;
    }
    if (['pending','queued'].includes(t.status) && !t.stopReason) {
      if (s.deps?.some(d => ['blocked','failed'].includes(tasks.get(d)?.status))) { event('stop',id,{stopReason:'dependency'}); if (!t.tree?.children.length) return finish(t,'blocked','dependency'); }
      if (!t.stopReason && (state.paused || t.paused || s.deps?.some(d => tasks.get(d)?.status !== 'done'))) return;
    }
    if (s.mode && s.mode !== 'single') return inspectGroup(t,{event,finish,paused:() => state.paused || t.paused,closing:() => closing,signalTick:() => signal(id),git:t.stopReason ? {files:t.baseline || {}} : await gitState()});
    if (['pending','queued'].includes(t.status)) {
      const baseline = (await gitState()).files;
      if (s.runId) event('attach',id,{baseline,runId:s.runId,status:'running',retries:0,nudges:[]});
      else await reserve(t, 'start', 'dependencies ready', baseline);
    }
    if (t.intent) {
      if (!state.paused && !t.paused) await dispatch(t);
      else if (t.intent.type === 'nudge') stopRun(t.intent.parent);
      return;
    }
    let observed;
    try { observed = readRun(t.runId); }
    catch { if (!t.unavailable) event('unavailable',id,{unavailable:true}); return; }
    if (t.unavailable) event('available',id,{unavailable:false});
    const r = observed;
    if (r.stale) return finish(t,'blocked','stale',r.error);
    if (t.stopReason) {
      if (active(r.status)) { stopRun(r.id); return; }
      return finish(t,'blocked',t.stopReason);
    }
    const { progress:p, reason, evidence } = observe(t,r,logView(r),await gitState());
    if (JSON.stringify(p) !== JSON.stringify(t.progress)) {

      event('progress',id,{progress:p});
    }
    function block(why) {
      if (!active(r.status)) return finish(t,'blocked',why);
      event('stop',id,{stopReason:why});
      if (why === 'stall') runtime.failStalledRun(r.id);
      else stopRun(r.id);
    }
    if (reason) {
      if (['forbidden-action','budget','loop'].includes(reason)) return block(reason);
      if (r.status === 'stopped') return finish(t,'blocked','stopped');
      if (!t.nudges.includes(reason)) {
        event(reason,id,{lastEvidence:evidence});
        await reserve(t,'nudge',reason);
        return;
      }
      if (reason === 'stall' || !active(r.status)) return block(reason);
    }
    if (active(r.status)) return;
    if (r.status !== 'completed') {
      if (['failed','timeout'].includes(r.status) && t.retries < (s.maxRetries ?? 1)) await reserve(t,'retry',r.status);
      else await finish(t,'blocked',r.status,r.error);
      return;
    }
    const result = fs.readFileSync(r.resultFile,'utf8');
    if (s.gate && t.status !== 'review') event('review',id,{status:'review'});
    const pass = await passesGate(s.gate,s.cwd,r.resultFile);
    if (s.gate) event('gate',id,{gatePassed:pass});
    if (t.stopReason) return finish(t,'blocked',t.stopReason);
    if (pass) await finish(t,'done','completed',result);
    else if (!t.nudges.includes('gate')) await reserve(t,'nudge','gate');
    else await finish(t,'blocked','gate');
  }
  const signalled = new Set();
  function signal(id) {
    if (busy.has(id)) signalled.add(id);
    else setImmediate(() => tick(id));
  }
  function tick(only) {
    const admitted = t => !t.report && (t.admittedAt || !['pending','queued'].includes(t.status));
    let count = [...tasks.values()].filter(admitted).length;
    for (const [id,t] of tasks) {
      if ((only && only !== id) || closing || busy.has(id)) continue;
      if (t.report) {
        notify(t);
        if (!t.wake && (t.spec.wakeRequested || t.spec.originSessionId || (t.spec.wakeRequested !== false && t.spec.wakeTarget))) {
          busy.add(id);
          wakeTask(t).catch(e => console.warn('[agent-bridge] wake receipt unavailable:', e.code || e.name))
            .finally(() => busy.delete(id));
        }
        continue;
      }
      if (!admitted(t) && !t.stopReason) {
        const deps = (t.spec.deps || []).map(d => tasks.get(d)?.status);
        if (!deps.some(status => ['failed','blocked'].includes(status))) {
          if (state.paused || t.paused || deps.some(status => status !== 'done')) continue;
          if (count >= config.maxTasks) {
            if (t.status !== 'queued') event('task-queued',id,{status:'queued'});
            continue;
          }
          event('admit',id,{admittedAt:new Date().toISOString()});
          count++;
        }
      }
      busy.add(id);
      inspect(t).catch(e => {
        const msg = compact(e.message);
        if (t.tree?.children.length) {
          const tree = structuredClone(t.tree);
          cancelTree(t,tree,msg);
          event('stop',id,{stopReason:msg,tree});
          if (![...nodes(tree)].some(n => active(runs.get(n.runId)?.status))) {
            tree.status = 'blocked'; tree.summary = msg;
            event('tree-error',id,{tree});
            return finish(t,'blocked',msg,treeReport(tree));
          }
          return;
        }
        if (t.slots) {
          const live = t.slots.filter(slot => active(runs.get(slot.runId)?.status));
          if (!live.length) return finish(t,'blocked',msg,t.slots.map(slot => [slot.runId,slot.status,slot.summary].filter(Boolean).join(' | ')).join('\n'));
          event('stop',id,{stopReason:msg});
          for (const slot of live) stopRun(slot.runId);
          return;
        }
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
        if (t.report && !closing) setImmediate(() => tick());
        if (signalled.delete(id)) tick(id);
      });
    }
  }
  const key = randomUUID(), startedAt = new Date().toISOString();
  function taskCounts() {
    const counts = {running:0,queued:0,pending:0};
    for (const t of tasks.values()) if (!t.report) {
      if (t.admittedAt || !['pending','queued'].includes(t.status)) counts.running++;
      else counts[t.status]++;
    }
    return counts;
  }
  const info = () => ({ online:true,controlVersion:1, taskDepth:2, taskModes:modes, scheduling:config,taskCounts:taskCounts(), paused:state.paused, pid:process.pid, startedAt });
  const view = t => ({ ...identity(t),id:t.spec.id, title:compact(t.spec.title), status:t.status, mode:t.spec.mode || 'single',tree:t.tree,spent:t.spent,
    ...(t.tree?.children.length ? {children:dockTask(t).children} : t.slots ? {children:t.slots.map((slot,i) => ({...(t.spec.steps || t.spec.targets)[i],prompt:undefined,...slot,runId:runs.has(slot.runId) ? slot.runId : null})),spent:t.spent} : {}), unavailable:!!t.unavailable, runId:t.runId, retries:t.retries || 0,
    workState:t.report ? 'result_available' : t.intent?.parent ? 'recovering' : t.status === 'pending' && t.spec.deps?.length ? 'waiting_for_children' : 'working' });
  async function handle(method,args,actorSessionId) {
    function control(action, t, r) {
      const originSessionId = t?.spec.originSessionId ?? r?.originSessionId ?? null;
      append({type:'control',action,actorSessionId:actorSessionId || originSessionId,originSessionId,
        taskId:t?.spec.id || r?.taskId, runId:r?.id});
    }
    if (closing && (['post','resume','pause'].includes(method) || method === 'runtime' && ['startRun','steerRun','nudgeRun'].includes(args[0]))) throw Error('daemon draining');
    switch (method) {
      case 'terminal': {
        const t = [...tasks.values()].find(t => !t.report && (t.runId === args || t.intent?.id === args || t.attemptIds?.includes(args) || t.slots?.some(slot => slot.runId === args)));
        if (t) {
          if (busy.has(t.spec.id)) signalled.add(t.spec.id);
          else setImmediate(() => tick(t.spec.id));
        }
        return { ok:true };
      }
      case 'runtime': {
        const [name, ...params] = args;
        if (!publicMethods.has(name)) throw Error('unknown runtime method');
        if (['stopRun','steerRun','nudgeRun','ackNotifications'].includes(name)) {
          const id = name === 'steerRun' ? params[0]?.runId : params[0];
          const r = runs.get(id);
          if (r || name === 'ackNotifications') control(name,undefined,r);
        }
        return runtime[name](...params);
      }
      case 'wakeReceipt': return wakeReceipt(...args);
      case 'sessions': return listSessions();
      case 'state': {
        const cutoff = Date.now() - (args ?? 24)*3600000;
        const visible = Array.from(tasks.values()).filter(t => !t.report || Date.parse(t.endedAt) >= cutoff);
        return { ...runtime.dockState(args ?? 24), taskCounts:taskCounts(),tasks:visible.map(t => {
          const row = dockTask(t);
          return {...row,progress:{completed:row.settled,total:row.total},tree:[row.tree]};
        }).concat(teamRows()), supervisor:state.paused ? 'paused' : 'online' };
      }
      case 'teamSync': mergeTeam(args,append); return {ok:true};
      case 'whoami': return {sessionId:actorSessionId ?? null,supervisor:info(),
        tasks:[...tasks.values()].filter(t => actorSessionId && t.spec.originSessionId === actorSessionId).map(view)
          .concat(teamRows().filter(t => t.sessionId === actorSessionId)),
        runs:[...runs.values()].filter(r => actorSessionId && r.originSessionId === actorSessionId).map(r => ({
          id:r.id,title:r.title,status:r.status,source:r.source,originSessionId:r.originSessionId,ownerSessionId:r.ownerSessionId}))};
      case 'claim': {
        const t = args.taskId && tasks.get(args.taskId), r = args.runId && runs.get(args.runId);
        if (!actorSessionId || (!!args.taskId === !!args.runId) || !(t || r)) throw Error('claim requires a session and one bridge target');
        control('claim',t,r);
        return t ? view(t) : r;
      }
      case 'ping': return info();
      case 'status': return { ...info(), tasks:Array.from(tasks.values(),view).concat(teamRows()) };
      case 'post': {
        if (tasks.has(args?.id)) return view(tasks.get(args.id));
        const leaves = validate(args,tasks);
        event('post',args.id,{spec:args,postCursor:state.cursor+1,tree:makeTree(args),...(leaves > leafLimit ? {stopReason:'leaf run limit (8)'} : {}),status:'pending',startedAt:new Date().toISOString()});
        if (leaves > leafLimit) {
          const t = tasks.get(args.id), tree = structuredClone(t.tree);
          cancelTree(t,tree,t.stopReason); tree.status = 'blocked'; tree.summary = t.stopReason;
          event('reject',args.id,{tree});
          busy.add(args.id);
          try { await finish(t,'blocked',t.stopReason,treeReport(tree)); }
          finally { busy.delete(args.id); }
        } else setImmediate(() => tick());
        return view(tasks.get(args.id));
      }
      case 'progress': {
        if (args && !tasks.has(args)) throw Error('unknown task');
        const selected = args ? [tasks.get(args)] : Array.from(tasks.values()).filter(t => !t.report);
        return { ...info(), tasks:selected.map(dockTask), progress:selected.flatMap(t => t.tree?.children.length ? [...nodes(t.tree)].filter(n => n.progress).map(n => ({taskId:t.spec.id,nodeId:n.nodeId,...n.progress})) : t.slots ? t.slots.filter(slot => slot.progress).map(slot => ({taskId:t.spec.id,...slot.progress})) : t.progress ? [{taskId:t.spec.id,...t.progress}] : []) };
      }
      case 'report': {
        const {since,scope = 'all',sessionId,controlSince = 0} = typeof args === 'number' ? {since:args} : args;
        if (![since,controlSince].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('invalid cursor');
        if (!['session','all'].includes(scope) || (scope === 'session' && typeof sessionId !== 'string')) throw Error('session scope requires sessionId');
        const matches = origin => scope === 'all' || origin === sessionId;
        const rows = [...tasks.values()].filter(t => !t.acked && t.reportCursor > since && matches(t.spec.originSessionId)).sort((a,b) => a.reportCursor-b.reportCursor);
        const page = rows.slice(0,6);
        const ops = controls.filter(c => c.cursor > controlSince && (matches(c.originSessionId) || matches(c.actorSessionId))).slice(0,51);
        const actions = ops.slice(0,50);
        return { cursor:page.at(-1)?.reportCursor ?? since, more:rows.length > page.length, reports:page.map(t => t.report),
          entries:page.map(t => ({...identity(t),id:t.spec.id,status:t.status,report:t.report})),
          actions,controlCursor:actions.at(-1)?.cursor ?? controlSince,moreActions:ops.length > actions.length };
      }
      case 'ack': {
        if (typeof args === 'string' ? !tasks.has(args) : !Number.isSafeInteger(args) || args < 0 || args > state.cursor) throw Error('invalid task or cursor');
        let acknowledged = 0;
        for (const [id,t] of tasks) if (t.report && !t.acked && (id === args || t.reportCursor <= (typeof args === 'number' ? args : 0))) {
          control('ack',t); event('ack',id,{acked:true}); notify(t); acknowledged++;
        }
        return { acknowledged };
      }
      case 'pause': case 'resume': {
        const target = args && tasks.get(args);
        if (args && !target) throw Error('unknown bridge task');
        control(method,target);
        if (method === 'resume') setImmediate(() => tick());
        return target ? view(target) : info();
      }
      case 'stopTask': {
        const t = tasks.get(args);
        if (!t) throw Error('unknown task');
        if (!t.report) {
          control('stopTask',t);
          event('stop',args,{stopReason:t.stopReason || 'stopped'});
          const ids = [...(t.attemptIds || []),...(t.slots || []).map(n => n.runId),t.runId,t.intent?.id,t.spec.runId];
          for (const id of ids) if (active(runs.get(id)?.status)) stopRun(id);
          signal(args);
        }
        return view(t);
      }
      case 'stop': {
        const draining = busy.size > 0 || runtime.drainingRuns().length > 0;
        if (!closing) {
          closing = true;
          // Let admitted children and wake deliveries finish before releasing discovery.
          const drain = setInterval(async () => {
            if (busy.size || runtime.drainingRuns().length || runtime.recoveringWakes.size) return;
            clearInterval(drain);
            await shutdownAll().catch(() => {});
            fs.unlinkSync(endpoint);
            process.exit(0);
          },100);
        }
        return { stopping:true, draining };
      }
      default: throw Error('unknown method');
    }
  }
  const server = http.createServer(async (req,res) => {
    res.setHeader('content-type','application/json');
    try {
      if (req.headers.authorization !== 'Bearer ' + key) { res.writeHead(403); return res.end('{}'); }
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/state') {
        const hours = Number(url.searchParams.get('hours') ?? 24);
        return res.end(JSON.stringify(await handle('state', Number.isFinite(hours) ? hours : 24)));
      }
      if (req.method === 'GET' && url.pathname === '/progress') {
        return res.end(JSON.stringify(await handle('progress', url.searchParams.get('taskId'))));
      }
      if (req.method !== 'POST' || url.pathname !== '/rpc') { res.writeHead(404); return res.end('{}'); }
      req.setEncoding('utf8');
      let body = '';
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 16*1024*1024) throw Error('request too large'); }
      const {method,args,actorSessionId} = JSON.parse(body);
      res.end(JSON.stringify(await handle(method,args,actorSessionId)));
    } catch (e) { res.writeHead(400); res.end(JSON.stringify({error:compact(e.message)})); }
  });
  await new Promise((ok,fail) => server.once('error',fail).listen(0,'127.0.0.1',ok));
  runtime.onTerminal(id => handle('terminal', id));
  runtime.recoverRuns();
  atomic(endpoint,JSON.stringify({port:server.address().port,pid:process.pid,startedAt,key}));
  tick();
  // A dedicated maintenance tick keeps scan cadence independent of task RPCs and admission.
  setInterval(() => runtime.sweepStaleRuns(),config.staleScanMs);
  setInterval(() => { expireSessions(); tick(); }, 1500);
}
if (process.argv[1] && path.resolve(process.argv[1]) === self) daemon().catch(e => {
  if (e.code !== 'EADDRINUSE') { console.error(compact(e.message)); process.exitCode = 1; }
});
