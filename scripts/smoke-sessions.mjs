import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

async function checkDock(state,pkg) {
  const require = createRequire(import.meta.url);
  const {chromium} = require('playwright');
  const browser = await chromium.launch({channel:'msedge',headless:true});
  try {
    const page = await browser.newPage({locale:'en-US'});
    await page.route('http://127.0.0.1:39520/**',route => route.fulfill({contentType:'application/json',
      headers:{'access-control-allow-origin':'*'},body:JSON.stringify(route.request().url().endsWith('/state') ? state : {providers:[]})}));
    await page.setContent('<main id="dock"></main>');
    for (const name of ['react','react-dom']) await page.addScriptTag({
      path:path.join(path.dirname(require.resolve(name+'/package.json')),'umd',name+'.production.min.js')});
    await page.evaluate(() => {
      window.__ModuleLoader__ = {load({factory}) {
        factory(() => window.React).apply({slots:{inject:(_,fn) => fn(),register:(_,Dock) =>
          ReactDOM.createRoot(document.querySelector('main')).render(React.createElement(Dock))}});
      }};
    });
    await page.addScriptTag({path:path.join(pkg,'client.js')});
    await page.getByText('Aerial ▸',{exact:true}).click();
    await page.getByText('Agent Teams · read-only',{exact:true}).waitFor();
    for (const [id,session] of [['from-a','A'],['from-b','B']]) {
      const tree=page.locator('[data-task-id="'+id+'"]');
      assert.ok((await tree.locator('summary').innerText()).includes(' · '+session+' · '));
      assert.ok(await tree.getAttribute('open') !== null);
      assert.ok((await page.locator('[data-team-session="'+session+'"]').innerText()).includes('task-1'));
    }
    console.log('PASS Edge Dock: two expanded bridge trees and two independent Team rows');
  } finally {await browser.close();}
}

const pkg = path.resolve(process.argv[2], 'node_modules/@cobax/dsh-agent-bridge');
const home = fs.mkdtempSync(path.join(os.tmpdir(),'bridge-sessions-'));
process.env.DSH_AGENT_BRIDGE_HOME = home;
const load = file => import(pathToFileURL(path.join(pkg,file)));
const sup = await load('bridge/supervisor.mjs');
const {apply} = await load('index.js');
const {startWakeHost} = await load('bridge/wake-host.mjs');
const listeners = new Map(), tools = new Map(), cleanup = [], messages = [];
const sessions = ['A','B','worker'].map((id,i) => ({id,seq:1,header:{origin:i === 2 ? 'subagent' : 'user',createdAt:10-i}}));
const agents = sessions.map(session => ({session,followup(message) { messages.push({id:session.id,text:message.content[0].text}); }}));
const first = {id:'task-1',subject:'Team one',status:'pending',revision:1,blockedBy:[],ownerId:'member'};
const board = new Map([['A',[first]],['B',[{...first,subject:'Independent board'}]]]);
const reads = [];
const ctx = {
  tools:{register(t) { tools.set(t.name,t); return () => {}; }},
  systemPrompt:{section:() => () => {}},
  agents:{list:() => agents,get:id => agents.find(a => a.session.id === id)},
  sessions:{flush:async () => true}, sessionController:{resolveAgent:async () => ({})},
  agentTeams:{listTasks(agent) { reads.push(agent.session.id); return board.get(agent.session.id); }},
  effect(fn) { cleanup.push(fn()); },
  inject(deps,fn) { if (deps.includes('agentTeams')) fn(ctx); },
  on(name,fn) { if (!listeners.has(name)) listeners.set(name,[]); listeners.get(name).push(fn); }
};
async function emit(id,type,data) {
  const session = ctx.agents.get(id).session, event = {seq:session.seq++,type,data,time:Date.now()};
  await Promise.all((listeners.get('session/event') || []).map(fn => fn(session,event)));
}
async function poll(fn) {
  for (let i=0;i<200;i++) { const result=await fn(); if (result) return result; await delay(60); }
  throw Error('session fixture timed out');
}
const tool = async (id,name,args={}) => tools.get(name).execute(args,{agent:ctx.agents.get(id)});
const parsed = async (...args) => JSON.parse(await tool(...args));
const task = (id,wakeTarget) => ({id,wakeTarget,title:id,cwd:home,agent:'fixture',prompt:'42',maxRetries:0});
const events = () => fs.readFileSync(path.join(home,'state.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
const team = async () => (await sup.call('state')).tasks.filter(t => t.source === 'team');
fs.writeFileSync(path.join(home,'providers.json'),JSON.stringify({providers:[{id:'fixture',type:'generic-cli',
  command:process.execPath,args:['-e','console.log(42)']}]}));
try {
  apply(ctx,{port:0});
  cleanup.push(startWakeHost(ctx,Promise.resolve(m => m)));
  await poll(() => fs.existsSync(path.join(home,'wake.endpoint')));
  await poll(async () => (await team()).length === 2);
  assert.deepEqual(reads.sort(),['A','B']);
  await tool('B','supervisor_pause');
  await tool('A','supervisor_post',task('from-a',['B','B']));
  await tool('B','supervisor_post',task('from-b',['A']));
  for (const id of ['A','B']) {
    const rows=(await parsed(id,'supervisor_status')).tasks.filter(t => t.source === 'bridge');
    assert.deepEqual(rows.map(t => [t.id,t.originSessionId,t.ownerSessionId]),[['from-a','A','A'],['from-b','B','B']]);
    assert.deepEqual((await parsed(id,'bridge_whoami')).tasks.map(t => t.originSessionId),[id,id]);
  }
  if (process.argv.includes('--dock')) await checkDock(await sup.call('state'),pkg);
  assert.equal((await parsed('B','supervisor_claim',{taskId:'from-a'})).ownerSessionId,'B');
  assert.equal((await parsed('B','supervisor_pause',{taskId:'from-a'})).paused,true);
  assert.equal((await parsed('B','supervisor_resume',{taskId:'from-a'})).paused,false);
  await tool('B','agent_stop',{runId:'task:from-a'});
  await tool('B','supervisor_resume');
  await poll(() => messages.length === 2);
  for (const [title,id] of [['from-a','B'],['from-b','A']]) {
    const hits=messages.filter(m => m.text.includes(title));
    assert.equal(hits.length,1); assert.equal(hits[0].id,id); assert.match(hits[0].text,/失败节点/);
  }
  const report=await tool('B','supervisor_report',{scope:'session'});
  assert.match(report,/from-b · done/); assert.doesNotMatch(report,/from-a · blocked/);
  assert.ok((await sup.taskReport()).actions.some(a => a.action === 'stopTask' && a.actorSessionId === 'B' && a.originSessionId === 'A'));
  await emit('B','user/message',{source:{kind:'user'}});
  await emit('A','user/message',{source:{kind:'dsh-agent-bridge'}});
  await tool('A','supervisor_post',task('active-target','active'));
  await poll(() => messages.some(m => m.id === 'B' && m.text.includes('active-target')));
  const all=await parsed('A','agent_run',{...task('broadcast','all'),async:true});
  await poll(async () => (await parsed('B','agent_status',{runId:all.runId})).wake);
  assert.deepEqual(messages.filter(m => m.text.includes(all.runId)).map(m=>m.id).sort(),['A','B']);
  const {port,token}=JSON.parse(fs.readFileSync(path.join(home,'wake.endpoint')));
  for (const sessionId of ['A','B']) {
    const response=await fetch('http://127.0.0.1:'+port+'/wake',{method:'POST',headers:{authorization:'Bearer '+token},
      body:JSON.stringify({sessionId,text:'duplicate',meta:{eventId:'run:'+all.runId,perSession:true}})});
    assert.equal(response.status,200);
  }
  assert.equal(messages.length,5);
  // A second independent Host shares the daemon but owns a different attached Lead.
  const third={session:{id:'C',seq:0,header:{origin:'user',createdAt:Date.now()+1}},
    followup:m => messages.push({id:'C',text:m.content[0].text})};
  const closeOther=startWakeHost({...ctx,agents:{list:() => [third],get:id => id==='C' ? third : undefined}},Promise.resolve(m => m));
  cleanup.push(closeOther);
  await poll(() => fs.readdirSync(path.join(home,'wake-hosts')).length===2);
  await tool('A','supervisor_post',task('other-host','active'));
  await poll(() => messages.some(m => m.id==='C' && m.text.includes('other-host')));
  await tool('B','supervisor_post',task('both-hosts','all'));
  await poll(() => messages.filter(m => m.text.includes('both-hosts')).length===3);
  assert.deepEqual(messages.filter(m => m.text.includes('both-hosts')).map(m=>m.id).sort(),['A','B','C']);
  cleanup.pop()();
  await tool('A','supervisor_post',task('remaining-host',['B']));
  await poll(() => messages.some(m => m.id==='B' && m.text.includes('remaining-host')));
  const update = {...first,revision:2,status:'in_progress',blockedBy:['other']};
  const event = task => ({version:2,teamId:'A',task});
  await emit('A','team/task',event(update));
  assert.deepEqual((await team()).find(t => t.sessionId==='A').blockedBy,['other']);
  const count=events().filter(e => e.type==='team').length;
  await emit('A','team/task',event(update));
  assert.equal(events().filter(e => e.type==='team').length,count);
  await emit('A','team/task',event({...update,status:'deleted',revision:3}));
  await emit('A','team/task',event(update));
  assert.deepEqual((await team()).map(t=>t.sessionId),['B']);
  board.set('B',[]);
  await emit('B','team/mode',{enabled:false});
  assert.equal((await team()).length,0);
  await emit('A','team/task',{version:99});
  assert.equal((await parsed('B','supervisor_status')).online,true);
  await tool('B','supervisor_ack',{taskId:'from-a'});
  const again=await sup.taskReport();
  assert.ok(again.actions.some(a=>a.action==='ack' && a.actorSessionId==='B'));
  assert.ok(!again.entries.some(e=>e.id==='from-a'));
  for (const dispose of cleanup.splice(0).reverse()) dispose?.();
  await sup.stopSupervisor();
  await sup.ensureSupervisor();
  assert.equal((await team()).length,0);
  assert.equal((await sup.supervisorStatus()).tasks.find(t => t.id==='from-a').ownerSessionId,'B');
  console.log('PASS two Lead contexts: global visibility, claim/stop/ack, scoped reports, explicit/active/all wakes, per-recipient replay, full/delta/deleted Team mirror and restart');
} finally {
  for (const dispose of cleanup.reverse()) dispose?.();
  await sup.stopSupervisor();
  fs.rmSync(home,{recursive:true,force:true});
}
