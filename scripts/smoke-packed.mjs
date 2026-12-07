import { smokeModes } from './smoke-modes.mjs';
import { smokeProviders } from './smoke-providers.mjs';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

// Pass the clean consumer directory after installing the release tarball.
const pkg = path.resolve(process.argv[2] || '.', 'node_modules', '@cobax', 'dsh-agent-bridge');
const cli = path.join(pkg, 'bridge', 'cli.mjs');
const supervisor = pathToFileURL(path.join(pkg, 'bridge', 'supervisor.mjs')).href;
const home = await mkdtemp(path.join(tmpdir(), 'dsh-packed-'));
process.env.DSH_AGENT_BRIDGE_HOME = home;
process.env.KIMI_BIN = process.execPath;
const fixture = path.join(home, 'fixture.cjs');
await writeFile(fixture, `const prompt = process.execArgv[process.execArgv.indexOf('-p') + 1];
if (process.execArgv.includes('-p') && prompt?.startsWith('fixture:stall')) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000);
  process.exit(0);
}
if (process.execArgv.includes('-p') && prompt?.startsWith('fixture:steer')) {
  if (!prompt.includes('42')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000);
  console.log('42');
  process.exit(0);
}`);
process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, '--require=' + JSON.stringify(fixture.replaceAll('\\\\','/'))].filter(Boolean).join(' ');
process.env.DSH_BRIDGE_FIXTURE = 'fixture-value';
process.env.DSH_MASK_TEST = 'synthetic-split-credential';
await mkdir(path.join(home,'cache'));
await writeFile(path.join(home,'cache','models.json'), JSON.stringify({copilot:{models:[],discoveredAt:new Date().toISOString()}}));
const env = { ...process.env, KIMI_BIN: process.execPath };
const exec = promisify(execFile);
const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, ...args],
  { env, cwd: home, timeout: 15000, windowsHide: true })).stdout);
const disposers = [];
try {
  const bridge = await import(pathToFileURL(path.join(pkg, 'index.js')));
  assert.deepEqual(bridge.inject, ['tools', 'systemPrompt']);
  const tools = new Map();
  const sections = [];
  bridge.apply({
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
    systemPrompt: { section(section) { sections.push(section); return () => sections.pop(); } },
    effect(setup) { disposers.push(setup()); },
  }, { port: 0 });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'delegation:policy');
  assert.equal(sections[0].order, 900);
  assert.equal(sections[0].interpolate, false);
  assert.match(sections[0].text, /agent_run/);
  assert.match(sections[0].text, /Never drop a delegated result/);
  assert.deepEqual(JSON.parse(await tools.get('agent_tree').execute({})).roots, []);
  assert.equal((await run('status')).online, true);
  const mcp = spawn(process.execPath,[cli,'mcp'],{env,stdio:'pipe',windowsHide:true});
  const lines = [];
  mcp.stdout.setEncoding('utf8').on('data',chunk => lines.push(chunk));
  const exited = new Promise((resolve,reject) => mcp.once('error',reject).once('close',resolve));
  mcp.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})+'\n');
  assert.equal(await exited,0);
  const advertised = JSON.parse(lines.join('')).result.tools;
  assert.ok(advertised.some(t=>t.name==='agent_run'));
  assert.deepEqual(advertised.find(t=>t.name==='supervisor_post').inputSchema.properties.mode.enum,['single','chain','parallel','escalate']);
  // Node -p reports the actual parent PID of the spawned CLI.
  const prompt = 'process.ppid';
  const { runId } = await run('run', '--agent', 'kimi', '--prompt', prompt);
  const record = await run('wait', runId, '--timeout', '10000');
  assert.equal(record.status, 'completed', record.error);
  assert.equal((await run('status', runId)).id, runId);
  const info = await run('status');
  assert.equal(info.online, true);
  assert.ok((await readFile(record.resultFile, 'utf8')).split(/\s+/).includes(String(info.pid)));
  assert.equal(record.workerPid, record.pid);
  assert.notEqual(record.pid, info.pid);
  assert.equal((await run('supervisor', 'start')).pid, info.pid);
  const core = await import(pathToFileURL(path.join(pkg, 'bridge', 'bridge.mjs')));
  const { recentStats } = await import(pathToFileURL(path.join(pkg,'bridge','providers.mjs')));
  const history = Array.from({length:23}, (_,i) => ({
    startedAt:new Date(i * 1000).toISOString(), endedAt:new Date(i * 1000 + 100).toISOString(),
    status:i < 3 ? 'failed' : 'completed', usage:{aiCredits:i < 3 ? 99 : 1},
  }));
  assert.deepEqual(recentStats(history.reverse()), {
    count:20, successRate:1, averageDurationMs:100, averageCostCredits:1, costSamples:20,
  });
  assert.equal(core.version, '0.8.0');
  assert.equal(record.wake, undefined, 'standalone run must not wake a Lead');
  // No wake endpoint in this profile. Exercise the registered Lead dispatch
  // and its durable fallback, including the two retry attempts.
  process.env.KIMI_BIN = process.execPath;
  const lead = { agent: { session: { id: 'smoke-lead', header: {} } } };
  const direct = JSON.parse(await tools.get('agent_run').execute({
    agent: 'kimi', prompt: '6 * 7', async: false,
  }, lead)).record;
  assert.equal(direct.originSessionId, 'smoke-lead');
  assert.equal(direct.wake.state, 'queued');
  assert.equal(direct.wake.attempts, 3);
  assert.equal((await core.listNotifications({ unreadOnly: true })).filter(n => n.runId === direct.id).length, 1);
  assert.equal((await core.ackNotifications(direct.id)).acknowledged, 1);
  const childExec = { agent: { session: { id:'fixture', header:{origin:'subagent'} } } };
  const tool = (name,args) => tools.get(name).execute(args,childExec);
  await smokeProviders({home,core,tool});
  const spec = { id: 'packed-gate', title: 'Gate regression', agent: 'fixture-cli', prompt: '42',
    cwd: home, maxRetries: 0, gate: { regex: '42' } };
  await tools.get('supervisor_post').execute(spec, lead);
  let taskWake;
  for (let i = 0; i < 120 && !taskWake; i++) {
    await delay(100);
    const rows = (await readFile(path.join(home, 'state.jsonl'), 'utf8')).trimEnd().split('\n').map(JSON.parse);
    taskWake = rows.find(e => e.taskId === spec.id && e.type === 'wake');
  }
  assert.equal(taskWake?.patch.wake.state, 'queued');
  const reports = await (await import(supervisor)).taskReport({});
  assert.match(reports.reports.join('\n'), /packed-gate · done/);
  assert.equal((await core.listNotifications()).filter(n => n.taskId === spec.id).length, 1);
  const sup = await import(supervisor);
  const single = (await sup.taskProgress(spec.id)).tasks[0];
  assert.equal(single.mode,'single');
  assert.equal(single.settled,1);
  assert.ok(single.children[0].summary.includes('42'));
  assert.equal((await sup.ackTasks(reports.cursor)).acknowledged, 1);
  assert.equal((await sup.taskReport({})).reports.length, 0);
  const getRows = async () => (await readFile(path.join(home,'state.jsonl'),'utf8')).trimEnd().split('\n').map(JSON.parse);
  for (const [id,prompt,extra] of [
    ['retry','process.exit(2)',{maxRetries:1}],
    ['stall','fixture:stall',{stallMs:250}],
  ]) {
    await tool('supervisor_post',{id,title:id,agent:'kimi',cwd:home,prompt,...extra});
    let report;
    for (let i=0; i<180 && !report; i++) {
      await delay(100);
      report = (await getRows()).find(e => e.taskId === id && e.type === 'report');
    }
    assert.equal(report?.patch.status,'blocked');
    assert.equal(report.patch.reason,id === 'stall' ? 'stall' : 'failed');
    const rows = (await getRows()).filter(e => e.taskId === id);
    assert.equal(rows.filter(e => e.action === (id === 'stall' ? 'nudge' : 'retry')).length,1);
    console.log(id, rows.filter(e => e.action === 'attach').map(e=>e.patch.runId),report.patch.reason);
  }
  const slow = JSON.parse(await tool('agent_run',{agent:'kimi',prompt:'fixture:steer'}));
  const steered = JSON.parse(await tool('agent_steer',{runId:slow.runId,extraInstructions:'42'}));
  assert.ok(steered.newRunId);
  const corrected = JSON.parse(await tool('agent_wait',{runId:steered.newRunId,timeoutMs:8000}));
  assert.equal(corrected.result.trim(),'42', corrected.record.error);
  assert.equal((await core.readRun(slow.runId)).status,'stopped');
  assert.match(await tool('agent_tail',{runId}),new RegExp(String(info.pid)));
  assert.ok(JSON.parse(await tool('agent_wait',{runId})).result.includes(String(info.pid)));
  assert.ok(JSON.parse(await tool('agent_tree',{})).roots.some(r=>r.id===runId));
  assert.match(await tool('agent_usage',{}),/queried/);
  // Kill the daemon during a run. Observe recovery via read-only status, without issuing a starting RPC.
  const interrupted = await core.startRun({ agent:'kimi',cwd:home,prompt:'setTimeout(()=>{},4500)' });
  process.kill(info.pid,'SIGKILL');
  let revived;
  for(let i=0;i<120;i++) {
    await delay(100);
    revived = await sup.peekSupervisor();
    if(revived.online && revived.pid !== info.pid) break;
  }
  assert.ok(revived.online && revived.pid !== info.pid);
  assert.equal((await core.readRun(interrupted.runId)).stale,true);
  assert.equal((await core.readRun(runId)).status,'completed');
  assert.equal((await sup.supervisorStatus()).tasks.length,3);
  assert.equal((await sup.taskReport({})).reports.length,2);
  assert.equal((await core.listNotifications()).filter(n=>n.runId===direct.id).length,1);
  const legacy = await mkdtemp(path.join(tmpdir(),'dsh-migrate-'));
  const old = (...args) => exec(process.execPath,[cli,...args],{env:{...env,DSH_AGENT_BRIDGE_HOME:legacy},windowsHide:true});
  try {
    await mkdir(path.join(legacy,'runs','old'),{recursive:true});
    await mkdir(path.join(legacy,'supervisor'));
    await writeFile(path.join(legacy,'runs','old','record.json'),JSON.stringify({id:'old',status:'completed',endedAt:new Date().toISOString()}));
    await writeFile(path.join(legacy,'notifications.jsonl'),[JSON.stringify({runId:'old'}),JSON.stringify({ack:['old']}),''].join('\n'));
    const event = {cursor:1,type:'done',taskId:'legacy',patch:{spec:{id:'legacy',title:'legacy'},status:'done',report:'legacy report',reason:'completed',reportCursor:1,acked:true}};
    await writeFile(path.join(legacy,'supervisor','tasks.jsonl'),JSON.stringify(event)+'\n');
    assert.equal(JSON.parse((await old('status','old')).stdout).status,'completed');
    assert.deepEqual(JSON.parse((await old('notifications','list','--unread')).stdout),[]);
    assert.deepEqual(JSON.parse((await old('supervisor','report')).stdout).reports,[]);
    await old('supervisor','stop');
    await writeFile(path.join(legacy,'state.jsonl'),'{"interrupted"',{flag:'a'});
    assert.equal(JSON.parse((await old('supervisor','status')).stdout).tasks[0].id,'legacy');
    assert.equal(JSON.parse((await old('notifications','list')).stdout).filter(n=>n.runId==='old').length,1);
  } finally { await old('supervisor','stop'); await rm(legacy,{recursive:true,force:true}); }
  await smokeModes({home,core,sup,tool,cli,runCli:run,leadPost:spec=>tools.get('supervisor_post').execute(spec,lead)});
  const concurrency = await exec(process.execPath,[fileURLToPath(new URL('./smoke-concurrency.mjs',import.meta.url)),pkg],
    {windowsHide:true,timeout:60000});
  console.log(concurrency.stdout.trim());
  const stale = await exec(process.execPath,[fileURLToPath(new URL('./smoke-stale.mjs',import.meta.url)),pkg],
    {windowsHide:true,timeout:60000});
  console.log(stale.stdout.trim());
  const sessionTest = await exec(process.execPath,[fileURLToPath(new URL('./smoke-sessions.mjs',import.meta.url)),path.resolve(process.argv[2] || '.')],
    {windowsHide:true,timeout:60000});
  console.log(sessionTest.stdout.trim());
  console.log('PASS packed: direct parent',info.pid,'revived',revived.pid,'run',runId,'stale',interrupted.runId);

} finally {
  for (const dispose of disposers.reverse()) dispose();
  await run('supervisor', 'stop');
  assert.equal((await run('status')).online, false);
  await rm(home, { recursive: true, force: true });
}
