import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const pkg = path.resolve(process.argv[2] || 'packages/agent-bridge');
const home = fs.mkdtempSync(path.join(os.tmpdir(),'dsh-stale-'));
process.env.DSH_AGENT_BRIDGE_HOME = home;
process.env.DSH_AGENT_BRIDGE_STALE_SCAN_MS = '1500';
const interval = 1500;
// Windows may close stdio immediately on TerminateProcess. Delay only the fixture's
// close callback to reproduce a lost transport acknowledgement independently of OS buffering.
const hook = path.join(home,'late-close.cjs');
fs.writeFileSync(hook,`const cp = require('node:child_process');
const spawn = cp.spawn;
cp.spawn = function(command,args,opts) {
  const child = spawn.apply(this,arguments);
  if (args?.includes('hold') && args.some(arg => arg.endsWith('worker.cjs'))) {
    const emit = child.emit;
    child.emit = function(event,...values) {
      if (event !== 'close') return emit.call(this,event,...values);
      setTimeout(()=>emit.call(this,event,...values),6000);
      return true;
    };
  }
  return child;
};
require('node:module').syncBuiltinESMExports();`);
process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS,'--require='+JSON.stringify(hook.replaceAll('\\','/'))].filter(Boolean).join(' ');
const fixture = path.join(home,'worker.cjs');
fs.writeFileSync(fixture,`const fs = require('node:fs');
if (process.argv[2] !== 'quiet') {
  setTimeout(()=>{},30000);
} else setTimeout(()=>console.log('awake'),8000);
console.log('ready');`);
fs.writeFileSync(path.join(home,'providers.json'),JSON.stringify({providers:['hold','quiet','direct'].map(id =>
  ({id,type:'generic-cli',command:process.execPath,args:[fixture,id]}))}));
const core = await import(pathToFileURL(path.join(pkg,'bridge/bridge.mjs')));
const sup = await import(pathToFileURL(path.join(pkg,'bridge/supervisor.mjs')));
const receipts = [];
const token = randomBytes(32).toString('hex');
const sink = http.createServer(async (req,res) => {
  if (req.headers.authorization !== 'Bearer '+token) { res.writeHead(403); return res.end(); }
  let body = '';
  for await (const chunk of req) body += chunk;
  const {meta,sessionId} = JSON.parse(body);
  receipts.push(meta.eventId);
  res.end(JSON.stringify({ok:true,sessionId}));
});
await new Promise(resolve => sink.listen(0,'127.0.0.1',resolve));
fs.writeFileSync(path.join(home,'wake.endpoint'),JSON.stringify({port:sink.address().port,token}),{mode:0o600});
async function until(fn) {
  const end = Date.now()+20000;
  do { const value = await fn(); if (value) return value; await delay(50); } while (Date.now()<end);
  throw Error('stale fixture timed out');
}
const base = {title:'stale test',prompt:'hold',cwd:home,wakeRequested:true,originSessionId:'qa'};
try {
  const info = await sup.ensureSupervisor();
  const quiet = await core.startRun({...base,agent:'quiet',wakeRequested:false,originSessionId:null});
  // Two waves in the same daemon also test release of its two provider slots.
  const latencies = [];
  const immediate = await core.startRun({...base,agent:'direct'});
  const worker = await until(async () => {
    const r = await core.readRun(immediate.runId);
    return r.outputBytes && r;
  });
  const killed = Date.now();
  if (process.platform === 'win32') {
    execFileSync('powershell.exe',['-NoProfile','-Command','Stop-Process -Force -Id '+Number(worker.workerPid)],{windowsHide:true});
  } else process.kill(worker.workerPid,'SIGKILL');
  const directResult = await core.waitRun(immediate.runId);
  assert.equal(directResult.stale,true,'ordinary force kill: '+directResult.error);
  assert.equal(directResult.error,'stale: child process gone');
  console.log('PASS ordinary OS kill ms',Date.parse(directResult.endedAt)-killed);
  for (const wave of [0,1]) {
    const direct = await core.startRun({...base,agent:'hold'});
    if (!wave) await sup.postTask({...base,id:'tree',mode:'chain',steps:[{role:'hold',agent:'hold'}]});
    const ids = [direct.runId];
    if (!wave) ids.push(await until(async () => (await sup.taskProgress('tree')).tasks[0].children[0].runId));
    for (const id of ids) {
      const live = await until(async () => {
        const r = await core.readRun(id);
        return r.outputBytes && r.workerPid && r;
      });
      const start = Date.now();
      process.kill(live.workerPid,'SIGKILL');
      const failed = await until(async () => {
        const r = await core.readRun(id);
        return r.endedAt && r;
      });
      const latency = Date.parse(failed.endedAt)-start;
      assert.ok(latency >= 0 && latency <= 2*interval,'kill latency '+latency);
      assert.equal(failed.status,'failed');
      assert.equal(failed.error,'stale: child process gone');
      assert.equal(failed.stale,true);
      assert.equal(failed.orphanPidAlive,false);
      latencies.push(latency);
    }
  }
  const tree = await until(async () => {
    const t = (await sup.taskProgress('tree')).tasks[0];
    return t.endedAt && t;
  });
  assert.equal(tree.status,'blocked');
  assert.equal(tree.children[0].status,'failed');
  const survivor = await core.waitRun(quiet.runId);
  assert.equal(survivor.status,'completed');
  assert.match(fs.readFileSync(survivor.resultFile,'utf8'),/awake/);
  assert.equal((await sup.peekSupervisor()).pid,info.pid);
  await delay(6500); // Include the delayed close callbacks before counting terminal rows and wakes.
  const rows = fs.readFileSync(path.join(home,'state.jsonl'),'utf8').trimEnd().split('\n').map(JSON.parse);
  const stale = rows.filter(e => e.type==='run' && e.patch.stale);
  assert.equal(stale.length,4);
  for (const e of stale) assert.equal(rows.filter(x=>x.runId===e.runId && x.patch.endedAt).length,1);
  assert.deepEqual(receipts.sort(),stale.map(e=>e.runId===tree.children[0].runId?'task:tree':'run:'+e.runId).sort());
  console.log('PASS stale kill ms',latencies,'quiet ms',Date.parse(survivor.endedAt)-Date.parse(survivor.startedAt),'wakes',receipts.length,'daemon',info.pid);
} finally { await sup.stopSupervisor(); sink.close(); }
