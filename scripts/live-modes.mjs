// Run with Node >=22 on the Windows QA machine with authenticated CLIs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const home = fs.mkdtempSync(path.join(os.tmpdir(),'dsh-live-051-'));
process.env.DSH_AGENT_BRIDGE_HOME = home;
const {postTask,supervisorStatus,stopSupervisor,taskReport,taskProgress,call} = await import('../packages/agent-bridge/bridge/supervisor.mjs');
const {startRun,readRun,listModels} = await import('../packages/agent-bridge/bridge/bridge.mjs');
const install = path.join(process.env.LOCALAPPDATA,'Programs','DeepSeek Harness');
const modelMeta = {'claude-sonnet':{contextK:200,tools:true,strengths:['code'],tier:'mid'}};
const providers = [
  {id:'claude-code',type:'generic-cli',command:'claude',args:['-p','--tools','','--','{prompt}'],modelMeta},
  {id:'dsh-native',type:'dsh-native',model:'["deepseek-account","deepseek-flash"]',command:path.join(install,'DeepSeek Harness.exe'),env:{ELECTRON_RUN_AS_NODE:'1'},
    args:['--expose-internals',path.join(install,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')],profile:'acp'},
  ...['PASS','MISS'].map(answer => ({id:'fixture-'+answer.toLowerCase(),type:'generic-cli',command:process.execPath,args:['-e','console.log("'+answer+'")']})),
];
const preferences = {budget:'low',prefer:['kimi','claude-code'],avoid:[]};
for (const [name,value] of Object.entries({providers:{providers},preferences})) {
  fs.writeFileSync(path.join(home,name+'.json'),JSON.stringify(value));
}
const cwd = fs.mkdtempSync(path.join(os.tmpdir(),'dsh-empty-job-'));
const base = {cwd,timeoutMs:120000};
async function task(id,spec) {
  await postTask({...base,title:id,id,...spec});
  for (let i=0;i<600;i++) {
    const t = (await supervisorStatus()).tasks.find(t=>t.id===id);
    if (['done','failed','blocked'].includes(t.status)) {
      const row = (await call('state')).tasks.find(row => row.id === id);
      assert.deepEqual(row,(await taskProgress(id)).tasks[0]);
      assert.equal(row.mode,spec.mode);
      assert.equal(row.settled,row.total);
      assert.deepEqual(row.currentSteps,[]);
      for (const child of row.children.filter(c => c.runId)) {
        assert.ok(Number.isFinite(child.durationMs) && child.summary && child.summary.split('\n').length <= 3);
        assert.ok(t.children.some(c => c.runId === child.runId));
      }
      fs.writeFileSync(path.join(home,id+'-dock.json'),JSON.stringify(row));
      console.log(id,t.status,t.children.map(c=>[c.agent,c.runId,c.elapsedMs,c.status].join('/')).join(' '));
      return t;
    }
    await delay(500);
  }
  throw Error(id+' did not settle');
}
let failed = false;
async function check(name, fn) {
  try { await fn(); } catch (e) { failed = true; console.error(name,e.message.slice(0,300)); }
}
try {
  console.log('Evidence directory',home);
  await check('chain',async () => {
    const t = await task('chain',{mode:'chain',prompt:'Reply with a single word. Use no tools.',
      steps:[{role:'writer',agent:'kimi',prompt:'Write the word ORCHID.'},
        {role:'reader',agent:'codex',prompt:'Copy the word from the previous answer.'}],gate:{regex:'^ORCHID[.!]?\\s*$'}});
    assert.equal(t.status,'done');
    const [first,second] = await Promise.all(t.children.map(c=>readRun(c.runId)));
    assert.notEqual(first.id,second.id);
    assert.ok(fs.readFileSync(second.promptFile,'utf8').includes('Previous step result:\n'+fs.readFileSync(first.resultFile,'utf8')));
  });
  await check('parallel',async () => {
    const t = await task('parallel',{mode:'parallel',prompt:'Reply only with LILAC. Use no tools.',targets:[{agent:'kimi'},{agent:'claude-code'}],gate:{regex:'LILAC'}});
    assert.equal(t.status,'done');
    const [a,b] = await Promise.all(t.children.map(c=>readRun(c.runId)));
    assert.ok(Date.parse(a.startedAt)<Date.parse(b.endedAt) && Date.parse(b.startedAt)<Date.parse(a.endedAt));
    const report=(await taskReport()).reports.find(r=>r.startsWith('parallel '));
    for(const r of [a,b]) assert.ok(report.includes(r.id));
  });
  for (const [id,second,status] of [['fallback','pass','done'],['exhaust','miss','blocked']]) {
    await check(id,async () => {
      const t = await task(id,{mode:'escalate',prompt:'gate',gate:{regex:'^PASS'},targets:[{agent:'fixture-miss'},{agent:'fixture-'+second}]});
      assert.equal(t.status,status); assert.equal(t.children[0].gatePassed,false);
      assert.equal(t.children[1].gatePassed,status==='done');
    });
  }
  await check('catalog',async () => {
    const c=await listModels(); assert.deepEqual(c.preferences,preferences); assert.deepEqual(c['claude-code'].modelMeta,modelMeta);
    assert.ok(c['claude-code'].stats.count>=1); console.log('catalog metadata, preferences, availability and statistics',c['claude-code'].available,c['claude-code'].stats.count);
  });
  await check('dsh-native',async () => {
    const {record:r} = await startRun({...base,agent:'dsh-native',prompt:'Reply only with JADE, without tools.',runMode:'sync',timeoutMs:60000});
    assert.equal(r.status,'completed');
    assert.equal(fs.readFileSync(r.resultFile,'utf8').trim(),'JADE');
    console.log('DSH ACP',r.id,r.status,r.stopReason,'JADE');
  });
} finally { await stopSupervisor(); }
if (failed) process.exitCode = 1;
