import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

export async function smokeModes({home,core,sup,tool,leadPost,cli,runCli}) {
  const file = path.join(home,'providers.json');
  const {providers} = JSON.parse(await readFile(file,'utf8'));
  const meta = {v:{tools:false,contextK:128,costInPerM:0,costOutPerM:1,strengths:[],tier:'low'}};
  providers[0].modelMeta = meta;
  providers.push({id:'brief-delay',type:'generic-cli',command:process.execPath,args:['-e','setTimeout(()=>{},2500)']},
    {id:'codex',modelMeta:meta},{id:'offline',type:'generic-cli',command:'missing-050-executable'});
  const script = path.join(home,'acp.cjs');
  await writeFile(script,`const send = data => console.log(JSON.stringify({jsonrpc:'2.0',...data}));
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params} = JSON.parse(line);
  if(method==='initialize' && process.env.NATIVE_TOKEN==='fixture-value') return send({id,result:{protocolVersion:1}});
  if(method==='session/new') return send({id,result:{sessionId:'s'}});
  if(method==='session/set_model') return send({id,result:{}});
  if(method==='session/prompt') {
    send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'PASS'}}}});
    send({id,result:{stopReason:'end_turn',usage:{totalTokens:6}}});
  }
});`);
  providers.push({id:'native',type:'dsh-native',command:process.execPath,args:[script],model:'fixture',
    apiKeyEnv:'NATIVE_TOKEN',env:{NATIVE_TOKEN:'${DSH_BRIDGE_FIXTURE}'}});
  await writeFile(file,JSON.stringify({providers}));
  const prefs={prefer:['offline'],budget:'low',avoid:['fixture-cli']};
  await writeFile(path.join(home,'preferences.json'),JSON.stringify(prefs));
  const catalog=JSON.parse(await tool('agent_models',{}));
  assert.deepEqual(catalog.preferences,prefs);
  assert.deepEqual(catalog.codex.modelMeta,meta);
  assert.deepEqual(catalog['fixture-cli'].modelMeta,meta);
  const fixture={agent:'fixture-cli'}, bad={agent:'offline'};
  const base={title:'packed',cwd:home,prompt:'echo'};
  async function post(id,spec,wake=false) {
    const args={...base,id,...spec};
    if(wake) await leadPost(args);
    else await tool('supervisor_post',args);
    for(let i=0;i<160;i++) {
      const t=(await sup.supervisorStatus()).tasks.find(t=>t.id===id);
      if(['done','failed','blocked'].includes(t.status)) return t;
      await delay(100);
    }
    throw Error(id+' did not finish');
  }
  for(const [mode,key,n] of [['chain','steps',6],['parallel','targets',5],['escalate','targets',5]]) {
    await assert.rejects(sup.postTask({...base,id:'oversize',mode,[key]:Array(n).fill({...fixture,role:'step'})}),/requires/);
  }
  const group = {...base,mode:'parallel'};
  const branch = targets => ({mode:'parallel',targets});
  await assert.rejects(sup.postTask({...group,id:'deep',targets:[branch([branch([fixture])])]}),/depth is 2/);
  const wide = await sup.postTask({...group,id:'wide',targets:Array.from({length:3},()=>branch(Array(3).fill(fixture)))});
  assert.equal(wide.status,'blocked');
  assert.match(wide.tree.summary,/limit/);
  assert.ok(wide.children.every(n=>n.children.every(c=>c.runId===null && c.status==='skipped')));
  const nested = await post('aggregate-gate',{mode:'escalate',gate:{regex:'^\\[fixture-cli\\]'},targets:[branch([fixture,fixture]),bad]});
  assert.equal(nested.status,'done');
  assert.equal(nested.children[0].gatePassed,true);
  assert.equal(nested.children[1].status,'skipped');
  for (const budget of [{maxTokens:10},{maxCredits:3}]) {
    const t = await post('tree-budget-'+Object.keys(budget)[0],{...group,budget,targets:[branch([fixture,fixture])]});
    assert.equal(t.status,'blocked'); assert.equal(t.tree.summary,'budget');
  }
  const capped = await post('retry-cap',{mode:'chain',steps:[{role:'retry',...bad,maxRetries:10}]});
  assert.equal(capped.status,'blocked'); assert.match(capped.tree.summary,/limit/);
  const timer = await post('node-timeout',{...group,targets:[{...branch([{agent:'brief-delay'}]),timeoutMs:150},fixture]});
  assert.deepEqual(timer.children.map(c=>c.status),['failed','completed']);
  assert.match(timer.children[0].summary,/timeout/);
  const retry = await post('retry-group',{mode:'chain',steps:[{role:'try',mode:'parallel',maxRetries:1,targets:[{...bad,maxRetries:0}]}]});
  assert.equal(retry.status,'failed'); assert.equal(retry.children[0].retries,1);
  const stopId = 'cancel-tree';
  await sup.postTask({...base,id:stopId,mode:'chain',steps:[
    {role:'both',...branch([{agent:'brief-delay'},{agent:'brief-delay'}])},{role:'later',...fixture}]});
  let running;
  for(let i=0;i<100;i++) {
    const first=(await sup.taskProgress(stopId)).tasks[0].children[0];
    if(first.children.every(c=>c.runId && c.status==='running')) { running=first.children.map(c=>c.runId); break; }
    await delay(20);
  }
  assert.equal(running?.length,2);
  await tool('agent_stop',{runId:'task:'+stopId});
  const stopped = await post(stopId,{});
  assert.equal(stopped.status,'blocked'); assert.equal(stopped.children[1].status,'skipped');
  for (const id of running) assert.equal((await core.readRun(id)).status,'stopped');
  console.log('PASS depth>2, nine leaves, aggregate gate, token/credit budgets, eight attempts, node timeout/retry and tree stop');
  const cliFile=path.join(home,'cli-task.json');
  const cliSpec={...base,id:'cli-mode',targets:[{mode:'chain',steps:[{role:'emit',...fixture}]}]};
  await writeFile(cliFile,JSON.stringify(cliSpec));
  assert.equal((await runCli('supervisor','post',cliFile,'--mode','parallel')).mode,'parallel');
  const mcpSpec={...base,id:'mcp-mode',mode:'escalate',targets:[bad,branch([fixture])]};
  const rpc=spawnSync(process.execPath,[cli,'mcp'],{cwd:home,windowsHide:true,encoding:'utf8',timeout:15000,
    input:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'supervisor_post',arguments:mcpSpec}})+'\n'});
  assert.equal(rpc.status,0);
  assert.equal(JSON.parse(JSON.parse(rpc.stdout).result.content[0].text).mode,'escalate');
  assert.equal((await post(cliSpec.id,{mode:'parallel',targets:[fixture]})).status,'done');
  assert.equal((await post(mcpSpec.id,mcpSpec)).status,'done');
  const seq=await post('two-step',{mode:'chain',steps:[{...fixture,role:'author'},{...fixture,role:'reader',prompt:'quote'}]},true);
  assert.equal(seq.status,'done');
  const [a,b]=await Promise.all(seq.children.map(child=>core.readRun(child.runId)));
  assert.notEqual(a.id,b.id);
  assert.ok((await readFile(b.promptFile,'utf8')).includes(await readFile(a.resultFile,'utf8')));
  const broken=await post('chain-failure',{mode:'chain',steps:[{...bad,role:'author'},{...fixture,role:'reader'}]});
  assert.equal(broken.status,'failed'); assert.equal(broken.children[1].runId,null);
  const parallel=await post('two-targets',{mode:'parallel',targets:[fixture,fixture]});
  assert.equal(parallel.status,'done'); assert.deepEqual(parallel.spent,{tokens:40,credits:4});
  const over=await post('combined-budget',{mode:'parallel',targets:[fixture,fixture],budget:{maxCredits:3}});
  assert.equal(over.status,'blocked');
  const mixed=await post('mixed',{mode:'parallel',targets:[bad,fixture]});
  assert.deepEqual(mixed.children.map(c=>c.status),['failed','completed']);
  const fallback=await post('fallback',{mode:'escalate',targets:[bad,fixture,fixture],gate:{regex:'echo'}});
  assert.deepEqual(fallback.children.map(c=>c.status),['failed','completed','skipped']);
  const exhausted=await post('exhaust',{mode:'escalate',targets:[fixture,fixture],gate:{regex:'never emitted'}});
  assert.equal(exhausted.status,'blocked');
  assert.deepEqual(exhausted.children.map(c=>c.gatePassed),[false,false]);
  const gated = {...base,id:'dock-review',mode:'parallel',targets:[fixture],
    gate:{cmd:'"'+process.execPath+'" -e "setTimeout(()=>{},750)"'}};
  await sup.postTask(gated);
  let reviewing;
  for(let i=0;i<120;i++) {
    const row=(await sup.taskProgress(gated.id)).tasks[0];
    if(row.children[0].status==='review') { reviewing=row; break; }
    await delay(30);
  }
  assert.deepEqual(reviewing?.currentSteps,[1]);
  assert.equal(reviewing.settled,0);
  assert.equal((await post(gated.id,gated)).status,'done');
  const rows=(await readFile(path.join(home,'state.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(e=>e.type==='run' && e.patch.taskId==='retry-cap').length,8);
  assert.equal(rows.filter(e=>e.type==='run' && e.patch.taskId==='retry-group').length,2);
  const report=rows.find(e=>e.taskId==='two-step' && e.type==='report').patch;
  assert.ok(report.report.includes(a.id) && report.report.includes(b.id));
  assert.equal(await readFile(report.reportFile,'utf8'),report.report);
  assert.equal(rows.filter(e=>e.type==='wake' && e.taskId==='two-step').length,1);
  const run=(agent,parentId)=>core.startRun({...base,agent,parentId,runMode:'sync'});
  const {record:native}=await run('native',a.id);
  assert.equal(native.status,'completed',native.error);
  assert.equal(await readFile(native.resultFile,'utf8'),'PASS');
  assert.equal(native.usage.totalTokens,6);
  await assert.rejects(run('native',native.id),/recursive/);
  const parent=(await run(fixture.agent,a.id)).record;
  assert.equal((await run('native',parent.id)).record.depth,2);
  const tooDeep=(await run(fixture.agent,parent.id)).record;
  await assert.rejects(run('native',tooDeep.id),/maxDepth/);
  await sup.postTask({...base,id:'restart-group',mode:'escalate',targets:[{agent:'brief-delay'},fixture]});
  let interrupted;
  for (let i=0;i<100;i++) {
    const state = await sup.supervisorStatus();
    const group = state.tasks.find(t=>t.id==='restart-group');
    if (group.children?.[0].status === 'running') {
      interrupted = group.children[0].runId;
      process.kill(state.pid,'SIGKILL'); break;
    }
    await delay(25);
  }
  assert.ok(interrupted);
  await delay(150);
  assert.equal((await core.readRun(interrupted)).stale,true);
  const recovered = await post('restart-group',{mode:'escalate',targets:[fixture]});
  assert.equal(recovered.status,'blocked');
  assert.equal(recovered.children[0].runId,interrupted);
  assert.equal(recovered.children[1].runId,null);
  console.log('PASS packed modes, aggregate budget, group wake, native ACP and ancestry');
}
