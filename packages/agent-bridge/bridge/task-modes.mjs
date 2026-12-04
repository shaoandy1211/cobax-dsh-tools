import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runs, logView } from './state.mjs';
import { startRun, stopRun } from './runtime.mjs';
import { active, compact, runCost, exceeds, observe } from './supervisor-rules.mjs';

export async function passesGate(gate, cwd, file) {
  if (!gate) return true;
  try {
    if (gate.cmd) await promisify(exec)(gate.cmd,{cwd,timeout:30000,windowsHide:true});
    else {
      const check = "process.exit(new RegExp(process.argv[1]).test(require('node:fs').readFileSync(process.argv[2],'utf8')) ? 0 : 1)";
      await promisify(execFile)(process.execPath,['-e',check,'--',gate.regex,file],{timeout:5000,windowsHide:true});
    }
    return true;
  } catch { return false; }
}

function total(slots) {
  const spent = {tokens:0,credits:0};
  for (const slot of slots) {
    const r = runs.get(slot.runId);
    if (!r) continue;
    const cost = runCost(r,fs.statSync(r.promptFile).size,r.outputBytes || 0);
    spent.tokens += cost.tokens;
    spent.credits += cost.credits;
  }
  return spent;
}

// Run ids are reserved in the journal before launch. Replay reattaches by id.
export async function inspectGroup(t, { event, finish, paused, git, closing }) {
  const s = t.spec, chain = s.mode === 'chain', parallel = s.mode === 'parallel';
  const items = chain ? s.steps : s.targets;
  const save = (action,patch) => event(action,s.id,patch);
  if (!t.slots) save('reserve',{status:'running',baseline:git.files,
    slots:items.map(() => ({runId:randomUUID(),status:'pending'}))});
  const slots = t.slots.map(slot => ({...slot}));
  const persist = (action,patch = {}) => save(action,{slots:slots.map(slot => ({...slot})),...patch});
  const halt = reason => save('stop',{stopReason:reason});
  if (!t.stopReason && exceeds(s.budget,null,total(slots))) halt('budget');
  for (const [i,slot] of slots.entries()) {
    if (slot.status !== 'pending' && slot.status !== 'running') continue;
    const item = items[i];
    let r = runs.get(slot.runId);
    if (!r) {
      if (t.stopReason) { slot.status = 'skipped'; continue; }
      if (paused() || closing() || !parallel && i > 0 && slots[i-1].status !== (chain ? 'completed' : 'failed')) continue;
      const context = chain && i > 0 ? fs.readFileSync(runs.get(slots[i-1].runId).resultFile,'utf8') : null;
      const prompt = [s.prompt,chain && 'Role: ' + item.role,item.prompt,
        context !== null && 'Previous step result:\n' + context,s.allowedPaths && 'Allowed paths: ' + JSON.stringify(s.allowedPaths),
        s.planSteps && 'Plan: ' + JSON.stringify(s.planSteps)].filter(Boolean).join('\n\n');
      try {
        await startRun({agent:item.agent,model:item.model,effort:s.effort,title:s.title,cwd:s.cwd,prompt,
          parentId:s.parentId,taskId:s.id,timeoutMs:s.timeoutMs}, {runId:slot.runId,supervised:true,recordUnavailable:true,
          beforeStart(next,bytes) { if (exceeds(s.budget,total(slots),runCost(next,bytes,0))) throw Error('budget'); }});
        r = runs.get(slot.runId);
      } catch (e) {
        if (runs.has(slot.runId)) throw e;
        slot.status = 'failed'; slot.summary = compact(e.message); slot.elapsedMs = 0;
        if (e.message === 'budget') halt('budget');
        persist('admission-failed');
        continue;
      }
    }
    const log = logView(r);
    const observed = observe({spec:s,baseline:t.baseline,promptBytes:fs.statSync(r.promptFile).size},r,log,git);
    if (!t.stopReason && (r.stale || observed.reason)) halt(r.stale ? 'stale' : observed.reason);
    if (active(r.status)) {
      slot.status = 'running';
      slot.progress = observed.progress;
      if (t.stopReason) stopRun(r.id);
      continue;
    }
    const result = fs.existsSync(r.resultFile) ? fs.readFileSync(r.resultFile,'utf8') : '';
    slot.elapsedMs = Math.max(0,Date.parse(r.endedAt)-Date.parse(r.startedAt));
    const checkGate = s.gate && (!chain || i === slots.length-1) && r.status === 'completed' && !t.stopReason;
    if (checkGate) slot.gatePassed = await passesGate(s.gate,s.cwd,r.resultFile);
    slot.status = r.status === 'completed' && slot.gatePassed !== false ? 'completed' : 'failed';
    slot.summary = compact([slot.gatePassed === false && 'gate failed',r.error,result].filter(Boolean).join(' · ') || r.status);
    delete slot.progress;
    persist('target-result');
  }
  if (t.stopReason) {
    for (const slot of slots) {
      if (active(runs.get(slot.runId)?.status)) stopRun(slot.runId);
    }
  }
  const spent = total(slots);
  if (!t.stopReason && exceeds(s.budget,null,spent)) halt('budget');
  if (JSON.stringify(slots) !== JSON.stringify(t.slots) || JSON.stringify(spent) !== JSON.stringify(t.spent))
    persist('progress',{spent});
  if (slots.some(slot => slot.status === 'running')) return;
  const success = slots.some(slot => slot.status === 'completed');
  const failed = slots.some(slot => slot.status === 'failed');
  const early = t.stopReason || (chain && failed) || (s.mode === 'escalate' && success);
  if (!early && slots.some(slot => slot.status === 'pending')) return;
  for (const slot of slots) if (slot.status === 'pending') slot.status = 'skipped';
  persist('collected',{spent});
  const ok = !t.stopReason && (s.mode === 'escalate' ? success : !failed);
  const status = ok ? 'done' : t.stopReason || s.mode === 'escalate' ? 'blocked' : 'failed';
  const rows = slots.map((slot,i) => [i+1,compact(items[i].role,80),items[i].agent,compact(items[i].model,80),slot.status,
    runs.has(slot.runId) ? slot.runId : 'unstarted',slot.elapsedMs !== undefined && slot.elapsedMs + 'ms',slot.summary].filter(Boolean).join(' | '));
  return finish(t,status,t.stopReason || (ok ? 'completed' : s.mode === 'escalate' ? 'exhausted' : 'failed'),rows.join('\n'));
}
