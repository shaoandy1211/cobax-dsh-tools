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
  const core = await import(pathToFileURL(path.join(pkg, 'bridge', 'bridge.mjs')));
  assert.equal(core.version, '0.2.0');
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
  assert.equal(core.listNotifications({ unreadOnly: true }).filter(n => n.runId === direct.id).length, 1);
  assert.equal(core.ackNotifications(direct.id).acknowledged, 1);
  const spec = { id: 'packed-gate', title: 'Gate regression', agent: 'kimi', prompt: '6 * 7',
    cwd: home, maxRetries: 0, gate: { regex: '42' } };
  await tools.get('supervisor_post').execute(spec, lead);
  let taskWake;
  for (let i = 0; i < 120 && !taskWake; i++) {
    await delay(100);
    const rows = (await readFile(path.join(home, 'supervisor', 'tasks.jsonl'), 'utf8')).trimEnd().split('\n').map(JSON.parse);
    taskWake = rows.find(e => e.taskId === spec.id && e.type === 'wake');
  }
  assert.equal(taskWake?.patch.wake.state, 'queued');
  const reports = await (await import(supervisor)).taskReport({});
  assert.match(reports.reports.join('\n'), /packed-gate · done/);
  assert.equal(core.listNotifications().filter(n => n.taskId === spec.id).length, 1);
  console.log('PASS: installed tools, prompt, worker exit, daemon identity, gate, Lead origin, three wake attempts, inbox/ack');
} finally {
  for (const dispose of disposers.reverse()) dispose();
  await run('supervisor', 'stop');
  assert.equal((await run('status')).online, false);
  await rm(home, { recursive: true, force: true });
}
