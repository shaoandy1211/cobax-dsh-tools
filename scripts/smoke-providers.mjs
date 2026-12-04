import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';

// The parent smoke supplies an already running daemon and its isolated profile.
export async function smokeProviders({home, tool, core}) {
  const file = path.join(home, 'providers.json');
  const save = providers => writeFile(file, JSON.stringify({providers}));
  const script = path.join(home, 'provider.cjs');
  await writeFile(script, `const [prompt,model,effort,cwd] = process.argv.slice(2);
if (prompt === 'stall') setTimeout(()=>{},30000);
else if (prompt === 'invalid') console.log('invalid');
else {
  const text = [prompt,model,effort,cwd,process.env.TEST_COPY].join('|');
  console.log(JSON.stringify({type:'delta',text:'partial'}));
  console.log(JSON.stringify({type:'usage',usage:{totalTokens:20,aiCredits:2}}));
  process.stdout.write(JSON.stringify({type:'result',text}));
}`);
  const cli = {id:'fixture-cli', type:'generic-cli', command:process.execPath,
    args:[script,'{prompt}','{model}','{effort}','{cwd}'], output:'jsonl',
    env:{TEST_COPY:'${DSH_BRIDGE_FIXTURE}'}, models:['fixture-v1'], defaults:{effort:'high'}};
  const missing = {id:'missing',type:'generic-cli',command:'nonexistent-dsh-040',
    env:{X:'${DSH_MISSING_TEST_VARIABLE}'}};
  const server = http.createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (req.url !== '/v1/chat/completions' || body.model !== 'fixture-model' ||
        req.headers.authorization !== 'Bearer fixture-value') { res.writeHead(400); return res.end(); }
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(': keepalive\r\n\r\n');
    const bytes = Buffer.from('data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\n');
    const split = bytes.indexOf(Buffer.from('你')) + 1;
    res.write(bytes.subarray(0,split));
    setTimeout(() => {
      res.write(bytes.subarray(split));
      if (body.messages[0].content === 'truncate') return res.end();
      res.end('data: {"choices":[],"usage":{"total_tokens":8}}\n\ndata: [DONE]\n\n');
    },10);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const api = {id:'fixture-http', type:'generic-http', baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',
    protocol:'openai-chat', apiKeyEnv:'HTTP_TOKEN', env:{HTTP_TOKEN:'${DSH_BRIDGE_FIXTURE}'}, models:['fixture-model']};
  try {
    const masked = {id:'masked',type:'generic-cli',command:process.execPath,apiKeyEnv:'CHILD_TOKEN',
      env:{CHILD_TOKEN:'${DSH_MASK_TEST}'},args:['-e',
        'const s=process.env.CHILD_TOKEN;process.stdout.write(s.slice(0,8));setTimeout(()=>console.log(s.slice(8)),40)']};
    await save([cli,missing,api,masked]);
    const models = async () => JSON.parse(await tool('agent_models',{}));
    const before = await models();
    assert.equal(before[cli.id].available,true);
    assert.equal(before[missing.id].available,false);
    for (const id of ['kimi','codex','copilot','opencode']) assert.equal(before[id].type,'builtin');
    const run = async (id,prompt,extra = {}) => JSON.parse(await tool('agent_run',{agent:id,prompt,cwd:home,async:false,...extra}));
    const prompt = 'literal & | " {cwd} $1';
    const echoed = await run(masked.id,'check masking');
    assert.equal(echoed.result,'<REDACTED>');
    for (const filename of [echoed.record.outputFile,path.join(home,'state.jsonl')]) {
      assert.ok(!(await readFile(filename,'utf8')).includes(process.env.DSH_MASK_TEST));
    }
    const r = await run(cli.id,prompt);
    assert.equal(r.result,[prompt,'fixture-v1','high',home,'fixture-value'].join('|'));
    assert.equal(r.record.usage.totalTokens,20);
    assert.match(await tool('agent_tail',{runId:r.runId}),/partial/);
    assert.ok(JSON.parse(await tool('agent_tree',{})).roots.some(x => x.id === r.runId));
    assert.equal(JSON.parse(await tool('agent_wait',{runId:r.runId})).result,r.result);
    const slow = await run(cli.id,'stall',{async:true});
    await tool('agent_stop',{runId:slow.runId});
    assert.equal((await core.waitRun(slow.runId)).status,'stopped');
    const invalid = await run(cli.id,'invalid');
    assert.equal(invalid.status,'failed');
    const stats = (await models())[cli.id].stats;
    assert.equal(stats.count,3);
    assert.equal(stats.successRate,1/3);
    assert.equal(stats.costSamples,1);
    assert.equal(stats.averageCostCredits,2);
    const response = await run(api.id,'hello');
    assert.equal(response.result,'你好');
    assert.equal(response.record.usage.totalTokens,8);
    assert.equal((await run(api.id,'truncate')).status,'failed');
    await save([{...cli,models:['new-model']}]);
    assert.equal((await run(cli.id,'reload')).record.model,'new-model');
    await assert.rejects(run(api.id,'removed'),/unknown provider/);
    await save([cli,{...cli}]);
    assert.match((await models()).configError,/duplicate/);
    await assert.rejects(run(cli.id,'invalid config'),/duplicate/);
    assert.equal((await models()).codex.type,'builtin');
    await save([cli]);
    console.log('PASS providers',r.runId,'cancel',slow.runId,'SSE',response.runId,'stats',JSON.stringify(stats));
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
