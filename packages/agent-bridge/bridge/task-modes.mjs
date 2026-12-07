import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runs, logView } from './state.mjs';
import { startRun, stopRun, failStalledRun } from './runtime.mjs';
import { active, compact, runCost, exceeds, observe } from './supervisor-rules.mjs';
import { dataDir } from './paths.mjs';
import { leafLimit } from './task-spec.mjs';

export async function passesGate(gate, cwd, file, signal) {
  if (!gate) return true;
  try {
    if (gate.cmd) await promisify(exec)(gate.cmd,{cwd,timeout:30000,windowsHide:true,signal});
    else {
      const check = "process.exit(new RegExp(process.argv[1]).test(require('node:fs').readFileSync(process.argv[2],'utf8')) ? 0 : 1)";
      await promisify(execFile)(process.execPath,['-e',check,'--',gate.regex,file],{timeout:5000,windowsHide:true,signal});
    }
    return true;
  } catch { return false; }
}

export function makeTree(spec,nodeId='1',parentNodeId=null) {
  const items = spec.steps || spec.targets;
  return {nodeId,parentNodeId,mode:spec.mode || 'single',role:spec.role ?? null,agent:spec.agent ?? null,
    model:spec.model ?? null,runId:null,status:'pending',durationMs:0,summary:'',
    children:items?.map((s,i) => makeTree(s,nodeId+'.'+(i+1),nodeId)) || []};
}
export function* nodes(tree) {
  yield tree;
  for (const child of tree.children) yield* nodes(child);
}
const open = n => n.status === 'pending' || active(n.status);
function settle(n,status,summary) {
  n.status = status;
  n.durationMs = n.startedAt ? Math.max(0,Date.now()-n.startedAt) : 0;
  n.summary = compact(summary);
  delete n.progress;
  delete n.reviewing;
}
const gates = new Map();
export function cancelTree(t,n,reason) {
  for (const child of n.children) cancelTree(t,child,reason);
  const key = t.spec.id + '/' + n.nodeId;
  gates.get(key)?.controller.abort();
  gates.delete(key);
  const run = runs.get(n.runId);
  if (run?.stale || run?.error === 'stall') { settle(n,'failed',run.error); return; }
  if (active(run?.status)) { stopRun(n.runId); return; }
  if (!runs.has(n.runId)) n.runId = null;
  if (open(n) && !n.children.some(open)) settle(n,n.status === 'pending' ? 'skipped' : 'blocked',reason);
}
function cost(ids) {
  const spent = {tokens:0,credits:0};
  for (const id of ids) {
    const r = runs.get(id);
    if (!r) continue;
    const c = runCost(r,fs.statSync(r.promptFile).size,r.outputBytes || 0);
    spent.tokens += c.tokens;
    spent.credits += c.credits;
  }
  return spent;
}
function output(n) {
  if (!n.children.length) return fs.readFileSync(runs.get(n.runId).resultFile,'utf8');
  const completed = n.children.filter(c => c.status === 'completed');
  if (n.mode !== 'parallel') return output(completed.at(-1));
  return completed.map(c => '['+(c.role || c.agent || c.nodeId)+']\n'+output(c)).join('\n\n');
}

export function treeReport(tree) {
  return [...nodes(tree)].map(n => '  '.repeat(n.nodeId.split('.').length-1) +
    [n.nodeId,n.role,n.mode,n.agent,n.model,n.status,n.runId || '—',n.durationMs+'ms',n.summary].filter(Boolean).join(' | ')).join('\n');
}

// A pass admits runnable leaves without waiting for their subprocesses. Every reservation
// is durable before startRun; a replay attaches to the same ID.
export async function inspectGroup(t,{event,finish,paused,git,closing,signalTick}) {
  const s = t.spec, tree = structuredClone(t.tree || makeTree(s));
  const ids = [...(t.attemptIds || [])];
  const failures = [...(t.failures || [])];
  const save = (action,extra={}) => event(action,s.id,{tree:structuredClone(tree),attemptIds:[...ids],failures:[...failures],...extra});
  if (!t.tree && t.slots) { // Resume an admitted v0.5 group without re-dispatch.
    t.slots.forEach((slot,i) => {
      const n = tree.children[i];
      Object.assign(n,{runId:slot.runId,status:slot.status,summary:slot.summary || '',durationMs:slot.elapsedMs || 0});
      if (slot.gatePassed !== undefined) n.gatePassed = slot.gatePassed;
      if (runs.has(slot.runId)) { ids.push(slot.runId); n.startedAt = Date.parse(runs.get(slot.runId).startedAt); }
    });
  }
  if (!t.baseline) save('reserve',{status:'running',baseline:git.files});
  const halt = why => { if (!t.stopReason) event('stop',s.id,{stopReason:why}); };
  function checkBudget() { if (exceeds(s.budget,null,cost(ids))) halt('budget'); }
  function remember(n) {
    failures.push({nodeId:n.nodeId,runId:n.runId,summary:n.summary,status:n.status});
  }

  function gateReady(n,rules,file) {
    const key = s.id+'/'+n.nodeId;
    let gate = gates.get(key);
    if (!gate) {
      gate = {controller:new AbortController()};
      gates.set(key,gate);
      n.reviewing = true;
      const evaluate = async () => {
        for (const rule of rules) if (!await passesGate(rule,s.cwd,file,gate.controller.signal)) return false;
        return true;
      };
      evaluate().then(pass => { gate.pass = pass; signalTick(); });
    }
    if (gate.pass === undefined) return false;
    n.gatePassed = gate.pass;
    gates.delete(key);
    return true;
  }

  async function visit(n,spec,input,brief,inheritedGates,retryLimit,timeout,parentDeadline) {
    if (!open(n) || t.stopReason) return;
    if (n.status === 'pending') {
      if (paused() || closing()) return;
      n.status = 'running';
      n.startedAt = Date.now();
    }
    timeout = spec.timeoutMs ?? timeout;
    retryLimit = spec.maxRetries ?? retryLimit;
    const deadline = Math.min(parentDeadline,n.startedAt+timeout);
    const timedOut = () => Date.now() >= deadline;
    const forwarded = n.mode === 'parallel' ? [] : inheritedGates;
    const rules = spec.gate ? [spec.gate,...forwarded] : forwarded;
    const instructions = spec === s ? brief : [...brief,spec.role && 'Role: '+spec.role,spec.prompt].filter(Boolean);
    if (timedOut()) {
      cancelTree(t,n,'timeout');
      if (open(n)) return;
      settle(n,'failed','timeout');
    } else if (n.children.length) {
      const chain = n.mode === 'chain', escalate = n.mode === 'escalate';
      for (const [i,c] of n.children.entries()) {
        if (t.stopReason || timedOut()) return;
        const prev = n.children[i-1];
        if (prev && (chain && prev.status !== 'completed' || escalate && !['failed','blocked'].includes(prev.status))) break;
        if (open(c)) await visit(c,(spec.steps || spec.targets)[i],chain && prev ? output(prev) : input,
          instructions,chain && i !== n.children.length-1 ? [] : rules,retryLimit,timeout,deadline);
      }
      if (t.stopReason) return;
      const bad = n.children.find(c => ['failed','blocked'].includes(c.status));
      const winner = n.children.find(c => c.status === 'completed');
      if (chain && bad || escalate && winner) {
        for (const c of n.children) if (c.status === 'pending') cancelTree(t,c,'skipped');
      }
      if (n.children.some(open)) return;
      const ok = escalate ? !!winner : !bad;
      const result = ok ? output(n) : (escalate ? 'exhausted: ' : '')+bad.summary;
      if (ok && n.mode === 'parallel' && inheritedGates.length) {
        const file = path.join(dataDir,'supervisor',s.id+'-'+n.nodeId+'.result.txt');
        if (!gates.has(s.id+'/'+n.nodeId)) fs.writeFileSync(file,result,{mode:0o600});
        if (!gateReady(n,inheritedGates,file)) return;
      }
      if (n.gatePassed === false) settle(n,'failed','gate failed');
      else settle(n,ok ? 'completed' : escalate ? 'blocked' : 'failed',result);
    } else {
      let r = runs.get(n.runId);
      if (!r) {
        if (paused() || closing()) return;
        if (!ids.includes(n.runId)) {
          if (ids.length >= leafLimit) { halt('leaf run limit (8)'); return; }
          n.runId ||= randomUUID();
          ids.push(n.runId);
          save('reserve-leaf');
        }
        const prompt = [...instructions,input !== null && 'Previous step result:\n'+input,
          s.allowedPaths && 'Allowed paths: '+JSON.stringify(s.allowedPaths),s.planSteps && 'Plan: '+JSON.stringify(s.planSteps)].filter(Boolean).join('\n\n');
        try {
          await startRun({agent:n.agent,model:n.model ?? undefined,effort:s.effort,title:s.title,cwd:s.cwd,prompt,
            parentId:s.parentId,taskId:s.id,timeoutMs:Math.max(1,deadline-Date.now())},{runId:n.runId,supervised:true,recordUnavailable:true,
            beforeStart(next,bytes) {
              if (t.stopReason || timedOut()) throw Error(t.stopReason || 'timeout');
              if (exceeds(s.budget,cost(ids),runCost(next,bytes,0))) { halt('budget'); throw Error('budget'); }
            }});
          r = runs.get(n.runId);
        } catch (e) {
          if (runs.has(n.runId)) throw e;
          n.runId = null;
          settle(n,t.stopReason ? 'blocked' : 'failed',e.message);
        }
      }
      if (r) {
        n.status = r.status === 'queued' ? 'queued' : 'running';
        n.model = r.model || n.model;
        const observed = observe({spec:s,baseline:t.baseline,promptBytes:fs.statSync(r.promptFile).size},r,logView(r),git);
        if (observed.reason === 'stall') failStalledRun(r.id);
        if (r.stale || observed.reason) halt(r.stale ? 'stale' : observed.reason);
        checkBudget();
        if (t.stopReason) return;
        if (active(r.status)) { n.progress = observed.progress; return; }
        delete n.progress;
        if (rules.length && r.status === 'completed') {
          if (!gateReady(n,rules,r.resultFile)) return;
        }
        settle(n,r.status === 'completed' && n.gatePassed !== false ? 'completed' : 'failed',
          [n.gatePassed === false && 'gate failed',r.error,r.resultSummary].filter(Boolean).join(' · ') || r.status);
        n.durationMs = Math.max(0,Date.parse(r.endedAt)-Date.parse(r.startedAt));
      }
    }
    if (n.status === 'failed' || n.status === 'blocked') {
      remember(n);
      if (!t.stopReason && (n.retries || 0) < retryLimit) {
        const retries = (n.retries || 0)+1;
        for (const key of Object.keys(n)) if (!['nodeId','parentNodeId'].includes(key)) delete n[key];
        Object.assign(n,makeTree(spec,n.nodeId,n.parentNodeId),{retries});
        save('retry-node');
      }
    }
  }
  checkBudget();
  if (!t.stopReason) await visit(tree,s,null,[s.prompt],[],0,Number(process.env.AGENT_BRIDGE_RUN_TIMEOUT_MS || 3600000),Infinity);
  checkBudget();
  if (t.stopReason) {
    cancelTree(t,tree,t.stopReason);
    if (!tree.children.some(open)) settle(tree,'blocked',t.stopReason);
  }
  const spent = cost(ids);
  if (JSON.stringify(tree) !== JSON.stringify(t.tree) || JSON.stringify(spent) !== JSON.stringify(t.spent))
    save('tree-progress',{spent});
  if (!open(tree)) {
    const ok = tree.status === 'completed';
    return finish(t,ok ? 'done' : tree.status,t.stopReason || (ok ? 'completed' : tree.mode === 'escalate' ? 'exhausted' : tree.status),treeReport(tree));
  }
}
