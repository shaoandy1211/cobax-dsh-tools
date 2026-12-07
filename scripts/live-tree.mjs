import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {pathToFileURL} from 'node:url';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { liveConcurrency } from './live-concurrency.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(),'dsh-tree-060-'));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(),'dsh-tree-job-'));
process.env.DSH_AGENT_BRIDGE_HOME = home;
fs.writeFileSync(path.join(home,'providers.json'),JSON.stringify({providers:[
  {id:'claude-code',type:'generic-cli',command:'claude',args:['-p','--tools','','--','{prompt}']},
]}));
const bridge = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2],'node_modules/@cobax/dsh-agent-bridge/bridge')+path.sep) : new URL('../packages/agent-bridge/bridge/',import.meta.url);
const sup = await import(new URL('supervisor.mjs',bridge));
const {readRun} = await import(new URL('bridge.mjs',bridge));
const received = [];
const token = randomBytes(32).toString('hex');
const sink = http.createServer(async (req,res) => {
  if (req.headers.authorization !== 'Bearer '+token) { res.writeHead(403); return res.end(); }
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  received.push(message);
  res.end(JSON.stringify({ok:true,sessionId:message.sessionId}));
});
await new Promise(resolve => sink.listen(0,'127.0.0.1',resolve));
fs.writeFileSync(path.join(home,'wake.endpoint'),JSON.stringify({port:sink.address().port,token}),{mode:0o600});
const base = {cwd,timeoutMs:240000,prompt:'Reply with exactly TREEPASS. Do not use tools or edit files.'};
const jobs = {
  acceptance:{mode:'chain',steps:[
    {role:'plan',agent:'kimi'},
    {role:'implement',mode:'parallel',targets:[{agent:'codex'},{agent:'claude-code'}]},
    {role:'review',agent:'kimi'},
    {role:'fix',mode:'escalate',targets:[{agent:'codex',gate:{regex:'^IMPOSSIBLE$'}},{agent:'codex',model:'gpt-6.2-astra'}]},
  ],gate:{regex:'TREEPASS'},originSessionId:'tree-qa',wakeRequested:true},
  single:{agent:'kimi'},chain:{mode:'chain',steps:[{role:'write',agent:'kimi'},{role:'read',agent:'codex'}]},
  parallel:{mode:'parallel',targets:[{agent:'kimi'},{agent:'claude-code'}]},
  escalate:{mode:'escalate',targets:[{agent:'kimi',gate:{regex:'^IMPOSSIBLE$'}},{agent:'codex'}]},
};
const exact = structuredClone(jobs.acceptance);
delete exact.steps[3].targets[0].gate;
delete exact.gate;
delete exact.originSessionId;
delete exact.wakeRequested;
jobs['acceptance-first'] = exact;
function flatten(n) {return [n,...n.children.flatMap(flatten)];}
try {
  console.log('Evidence',home);
  if (process.argv.includes('--dock')) {
    const a = structuredClone(jobs.acceptance);
    a.steps.push({role:'handoff',agent:'kimi'});
    const b = {mode:'parallel',targets:[{agent:'kimi'},{agent:'codex'}]};
    await Promise.all([['A',a],['B',b]].map(([id,spec]) =>
      sup.postTask({...base,...spec,id,title:id==='A'?'Implementation and review':'Independent checks'})));
    let best = -1, final;
    for (let i=0;i<1000;i++) {
      const state = await sup.call('state');
      if (state.taskCounts.running===2 && state.tasks.every(t => flatten(t.tree[0]).some(n => n.runId))) {
        const score = state.tasks.reduce((sum,t) => sum+t.progress.completed*10+flatten(t.tree[0]).filter(n=>n.runId).length,0);
        if (score>best) {
          fs.writeFileSync(path.join(home,'dock-live.json'),JSON.stringify(state));
          best = score;
        }
      }
      if (state.tasks.every(t=>t.endedAt)) { final=state; break; }
      await delay(250);
    }
    assert.ok(best>=0,'two concurrent task trees');
    assert.deepEqual(final?.tasks.map(t=>t.status),['done','done'],final?.tasks.map(t=>t.summary).join(' | '));
    fs.writeFileSync(path.join(home,'dock-done.json'),JSON.stringify(final));
    console.log('PASS two concurrent trees',final.tasks.map(t=>[t.id,t.mode,t.progress,t.elapsedMs]));
  } else if (process.argv.includes('--concurrent')) {
    await liveConcurrency({sup,readRun,received,base,acceptance:jobs.acceptance,home});
  } else await regression();
} finally {
  await sup.stopSupervisor();
  sink.close();
}
async function regression() {
  for (const [id,spec] of Object.entries(jobs)) {
    await sup.postTask({...base,...spec,id,title:id});
    let row;
    for(let i=0;i<540;i++) {
      row = (await sup.taskProgress(id)).tasks[0];
      if (['failed','done','blocked'].includes(row.status)) break;
      await delay(500);
    }
    const stateTask = (await sup.call('state')).tasks.find(t=>t.id===id);
    assert.deepEqual(stateTask,{...row,tree:[row.tree],progress:{completed:row.settled,total:row.total}});
    const evidence = flatten(row.tree).map(({nodeId,mode,role,agent,model,status,runId,durationMs,summary}) =>
      ({nodeId,mode,role,agent,model,status,runId,durationMs,summary}));
    fs.writeFileSync(path.join(home,id+'.json'),JSON.stringify(evidence));
    console.log(id,row.status,evidence.map(n=>[n.nodeId,n.status,n.runId,n.durationMs].join('/')).join(' '));
    assert.equal(row.status,'done',id+' '+row.tree.summary);
    for (const n of evidence) assert.ok(n.durationMs >= 0 && n.summary && (n.mode !== 'single' || n.status==='skipped' || n.runId));
    if (id === 'acceptance-first') {
      assert.deepEqual(row.tree.children[3].children.map(n=>n.status),['completed','skipped']);
      assert.equal(row.tree.children[3].children[1].runId,null);
    }
    if (id === 'acceptance') {
      fs.writeFileSync(path.join(home,'acceptance-dock.json'),JSON.stringify(row));
      const [plan,a,b,review,first,second] = await Promise.all(evidence.filter(n=>n.agent).map(n=>readRun(n.runId)));
      const prompt = r => fs.readFileSync(r.promptFile,'utf8'), result = r => fs.readFileSync(r.resultFile,'utf8');
      for (const r of [a,b]) assert.ok(prompt(r).includes('Previous step result:\n'+result(plan)));
      assert.ok(Date.parse(a.startedAt)<Date.parse(b.endedAt) && Date.parse(b.startedAt)<Date.parse(a.endedAt));
      assert.ok(prompt(review).includes('[codex]\n'+result(a)+'\n\n[claude-code]\n'+result(b)));
      for (const r of [first,second]) assert.ok(prompt(r).includes('Previous step result:\n'+result(review)));
      assert.deepEqual(row.tree.children[3].children.map(n=>n.status),['failed','completed']);
      for(let i=0;i<40 && !received.length;i++) await delay(100);
      assert.equal(received.length,1);
      assert.equal(received[0].meta.status,'completed');
      assert.match(received[0].text,/1\.4\.1 gate failed/);
    }
  }
  const id = 'live-stop';
  await sup.postTask({...base,id,title:id,mode:'chain',steps:[
    {role:'work',mode:'parallel',targets:[{agent:'kimi'},{agent:'codex'}]},{role:'later',agent:'kimi'}]});
  let live;
  for(let i=0;i<100;i++) {
    const children = (await sup.taskProgress(id)).tasks[0].children[0].children;
    if (children.every(c=>c.status==='running' && c.runId)) {
      const records = await Promise.all(children.map(c=>readRun(c.runId)));
      if (records.every(r=>r.status==='running' && r.workerPid)) { live=records; break; }
    }
    await delay(30);
  }
  assert.equal(live?.length,2);
  await sup.call('stopTask',id);
  for(let i=0;i<100;i++) {
    if ((await sup.taskProgress(id)).tasks[0].status==='blocked') break;
    await delay(100);
  }
  const stopped = (await sup.taskProgress(id)).tasks[0];
  assert.equal(stopped.status,'blocked'); assert.equal(stopped.children[1].status,'skipped');
  for (const r of live) {
    assert.equal((await readRun(r.id)).status,'stopped');
    assert.equal(sup.isProcessAlive(r.workerPid),false);
  }
  console.log('Verified stop',live.map(r=>r.id).join(' '));
}
