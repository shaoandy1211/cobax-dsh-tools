import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

// Pass the clean consumer directory after installing the release tarball.
const pkg = path.resolve(process.argv[2] || '.', 'node_modules', '@cobax', 'dsh-agent-bridge');
const cli = path.join(pkg, 'bridge', 'cli.mjs');
const supervisor = pathToFileURL(path.join(pkg, 'bridge', 'supervisor.mjs')).href;
const home = await mkdtemp(path.join(tmpdir(), 'dsh-packed-'));
process.env.DSH_AGENT_BRIDGE_HOME = home;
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
  assert.equal((await run('status')).online, false);
  // Node -p stands in for the Kimi CLI. It starts the real daemon with piped
  // stdio, which the bridge worker drains before writing its terminal record.
  const prompt = `import(${JSON.stringify(supervisor)}).then(async m => console.log((await m.ensureSupervisor()).pid))`;
  const { runId } = await run('run', '--agent', 'kimi', '--prompt', prompt);
  const record = await run('wait', runId, '--timeout', '10000');
  assert.equal(record.status, 'completed', record.error);
  assert.equal((await run('status', runId)).id, runId);
  const info = await run('status');
  assert.equal(info.online, true);
  assert.ok((await readFile(record.resultFile, 'utf8')).split(/\s+/).includes(String(info.pid)));
  function workerAlive() {
    try { process.kill(record.workerPid, 0); return true; } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  }
  assert.ok(Number.isSafeInteger(record.workerPid) && record.workerPid > 0);
  for (let i = 0; i < 100 && workerAlive(); i++) await delay(50);
  assert.equal(workerAlive(), false, 'dispatching worker must exit while the daemon stays online');
  assert.equal((await run('supervisor', 'start')).pid, info.pid);
  console.log('PASS: single plugin and delegation section, CLI status, async worker exited, daemon remained responsive');
} finally {
  for (const dispose of disposers.reverse()) dispose();
  await run('supervisor', 'stop');
  assert.equal((await run('status')).online, false);
  await rm(home, { recursive: true, force: true });
}
