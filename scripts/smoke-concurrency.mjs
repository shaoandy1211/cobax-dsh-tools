import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const pkg = path.resolve(process.argv[2]);
const home = fs.mkdtempSync(path.join(tmpdir(),'dsh-concurrency-'));
process.env.DSH_AGENT_BRIDGE_HOME = home;
process.env.DSH_AGENT_BRIDGE_MAX_TASKS = '2';
fs.writeFileSync(path.join(home,'config.json'),JSON.stringify({maxTasks:1,providerLimits:{worker:1},queueTimeoutMs:20000}));
const hold = path.join(home,'release');
const fixture = path.join(home,'worker.cjs');
fs.writeFileSync(fixture,`const fs=require('node:fs');
const timer=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(timer);console.log('PASS')}},30);
setTimeout(()=>process.exit(2),30000).unref();`);
fs.writeFileSync(path.join(home,'providers.json'),JSON.stringify({providers:[
  {id:'worker',type:'generic-cli',command:process.execPath,args:[fixture,hold]},
]}));
const sup = await import(pathToFileURL(path.join(pkg,'bridge/supervisor.mjs')));
const core = await import(pathToFileURL(path.join(pkg,'bridge/bridge.mjs')));
const spec = {title:'slot test',prompt:'PASS',cwd:home,agent:'worker',maxRetries:0};
const post = id => sup.postTask({...spec,id});
async function poll(check) {
  for (let i=0;i<200;i++) {
    const value = await check(await sup.call('state'));
    if (value) return value;
    await delay(50);
  }
  throw Error('scheduler fixture did not converge');
}
try {
  const info = await sup.ensureSupervisor();
  assert.deepEqual(info.scheduling,{staleScanMs:45000,maxTasks:2,maxProviderRuns:2,queueTimeoutMs:20000,providerLimits:{worker:1}});
  await post('first');
  const active = await poll(s=>s.live.find(r=>r.taskId==='first' && r.workerPid));
  await post('second');
  const queued = await poll(s=>s.live.find(r=>r.taskId==='second' && r.status==='queued'));
  await post('third');
  const full = await poll(s=>s.tasks.find(t=>t.id==='third' && t.status==='queued') && s);
  assert.deepEqual(full.taskCounts,{running:2,queued:1,pending:0});
  assert.equal(full.tasks.find(t=>t.id==='third').children[0].runId,null);
  const timeout = await core.startRun({...spec,timeoutMs:250});
  const expired = await core.waitRun(timeout.runId);
  assert.equal(expired.error,'provider queue timeout');
  assert.equal(expired.pid,null);
  const cancelled = await core.startRun(spec);
  await core.stopRun(cancelled.runId);
  const unstarted = await core.waitRun(cancelled.runId);
  assert.equal(unstarted.status,'stopped');
  assert.equal(unstarted.pid,null);
  await post('stop-before-admission');
  await sup.call('stopTask','stop-before-admission');
  await poll(s=>s.tasks.find(t=>t.id==='stop-before-admission')?.status==='blocked');
  process.kill(info.pid,'SIGKILL');
  await sup.ensureSupervisor();
  fs.writeFileSync(hold,'release');
  const final = await poll(s=>s.tasks.every(t=>t.endedAt) && s);
  assert.equal(final.tasks.find(t=>t.id==='first').status,'blocked');
  assert.equal((await core.readRun(active.id)).stale,true);
  assert.equal((await core.readRun(queued.id)).status,'completed');
  assert.equal(final.tasks.find(t=>t.id==='third').status,'done');
  assert.equal(final.finished.filter(r=>r.taskId==='second').length,1);
  assert.equal(final.finished.filter(r=>r.taskId==='stop-before-admission').length,0);
  assert.match(fs.readFileSync(path.join(home,'supervisor/task-second.report.txt'),'utf8'),/worker \| queued/);
  console.log('PASS task cap, provider timeout, stop before admission, crash replay with preserved queued run ID');
} finally {
  fs.writeFileSync(hold,'release');
  await sup.stopSupervisor();
}
