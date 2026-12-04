import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function until(check, description) {
  const deadline = Date.now()+300000;
  while (Date.now()<deadline) {
    const value = await check();
    if (value) return value;
    await delay(150);
  }
  throw Error('Timed out: '+description);
}

export async function liveConcurrency({sup,readRun,received,base,acceptance,home}) {
  const post = (id,spec) => sup.postTask({...base,...spec,id,title:'Live '+id,
    cwd:fs.mkdtempSync(path.join(home,'work-')),originSessionId:'lead-'+id,wakeRequested:true});
  const first = {agent:'codex'};
  const parallel = {mode:'parallel',targets:[first,first,first],budget:{maxTokens:500000}};
  const a = {...acceptance,budget:{maxTokens:1000000}};
  const terminal = id => until(async () => {
    const task = (await sup.taskProgress(id)).tasks[0];
    return task.endedAt && task;
  },id);
  const simultaneous = (ids,status) => until(async () => {
    const {live,tasks} = await sup.call('state');
    const failed = tasks.find(t=>ids.includes(t.id) && ['failed','blocked'].includes(t.status));
    if (failed) throw Error(failed.id+' ended '+failed.status+' before overlap');
    const selected = ids.map(id=>live.find(r=>r.taskId===id && r.status===status && r.workerPid));
    return selected.every(Boolean) && selected;
  },ids.join(' '));
  await Promise.all([post('A',a),post('B',parallel)]);
  const active = await simultaneous(['A','B'],'running');
  const queued = await until(async () => (await sup.taskProgress('B')).tasks[0].children.find(c=>c.status==='queued' && c.runId),'B queue');
  const {tasks,taskCounts} = await sup.call('state');
  assert.equal(taskCounts.running,2);
  fs.writeFileSync(path.join(home,'concurrent-dock.json'),JSON.stringify({tasks,taskCounts}));
  const results = await Promise.all(['A','B'].map(terminal));
  assert.deepEqual(results.map(t=>t.status),['done','done']);
  const all = (await sup.call('state')).finished;
  const rows = (await sup.supervisorStatus()).tasks;
  for (const t of results) {
    const own = all.filter(r=>r.taskId===t.id);
    const budget = own.reduce((n,r)=>n+(r.usage?.totalTokens ?? Math.ceil((fs.statSync(r.promptFile).size+r.outputBytes)/4)),0);
    assert.equal(rows.find(r=>r.id===t.id).spent.tokens,budget);
    const report = fs.readFileSync(path.join(home,'supervisor','task-'+t.id+'.report.txt'),'utf8');
    for (const r of all) assert.equal(report.includes(r.id),r.taskId===t.id);
    console.log('budget',t.id,budget,'runs',own.length);
  }
  const intervals = await Promise.all(active.map(r=>readRun(r.id)));
  assert.ok(Math.max(...intervals.map(r=>Date.parse(r.startedAt))) < Math.min(...intervals.map(r=>Date.parse(r.endedAt))));
  for (const r of intervals) console.log('overlap',r.taskId,r.id,r.startedAt,r.endedAt);
  const q = await readRun(queued.runId);
  assert.ok(q.providerQueued && q.queueWaitMs>0 && q.status==='completed');
  const codex = all.filter(r=>r.agent==='codex');
  assert.ok(codex.some(r=>Date.parse(r.endedAt)>=Date.parse(q.queuedAt) && Date.parse(r.endedAt)<=Date.parse(q.startedAt)));
  for (const r of codex) assert.ok(codex.filter(x=>x.startedAt<=r.startedAt && x.endedAt>r.startedAt).length<=2);
  console.log('queue',q.id,q.queuedAt,q.startedAt,q.queueWaitMs);
  await until(()=>received.length>=2,'wake A and B');
  assert.deepEqual(received.map(w=>w.meta.eventId).sort(),['task:A','task:B']);
  for (const w of received) {
    const id = w.meta.eventId.slice(5);
    assert.equal(w.sessionId,'lead-'+id);
    assert.ok(w.text.includes(id+' / Live '+id));
    assert.equal(w.meta.status,'completed');
    if (id==='A') assert.match(w.text,/1\.4\.1 gate failed/);
  }
  const chain = {mode:'chain',steps:[{...first,role:'write'},{agent:'kimi',role:'read'}]};
  await Promise.all([post('A-stop',a),post('B-survive',chain)]);
  const [stopped,survivor] = await simultaneous(['A-stop','B-survive'],'running');
  await sup.call('stopTask','A-stop');
  assert.deepEqual((await Promise.all(['A-stop','B-survive'].map(terminal))).map(r=>r.status),['blocked','done']);
  assert.equal((await readRun(stopped.id)).status,'stopped');
  assert.equal((await readRun(survivor.id)).status,'completed');
  console.log('stop',stopped.id,'survived',survivor.id);
  await Promise.all([post('restart-1',chain),post('restart-2',chain)]);
  const pair = await simultaneous(['restart-1','restart-2'],'running');
  const before = (await sup.peekSupervisor()).pid;
  await sup.stopSupervisor();
  await until(async () => !(await sup.peekSupervisor()).online,'daemon drained');
  const after = (await sup.ensureSupervisor()).pid;
  assert.notEqual(before,after);
  for (const r of pair) {
    const t = await terminal(r.taskId);
    assert.equal(t.status,'done');
    assert.equal(t.children[0].runId,r.id);
  }
  assert.equal(received.filter(w=>['task:A','task:B'].includes(w.meta.eventId)).length,2);
  console.log('restart',before,after,pair.map(r=>r.id).join(' '));
}
