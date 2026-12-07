import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { dataDir } from './paths.mjs';
export { compact as progressSummary } from './supervisor-rules.mjs';

const daemonFile = fileURLToPath(new URL('./daemon.mjs', import.meta.url));
const endpoint = path.join(dataDir, 'daemon.endpoint');
const readEndpoint = () => JSON.parse(fs.readFileSync(endpoint, 'utf8'));
export function isProcessAlive(pid) {
  const value = Number(pid);
  if (!Number.isFinite(value) || value <= 0) return false;
  try { process.kill(value, 0); return true } catch { return false }
}

async function request(ep, method, args, actorSessionId) {
  if (!isProcessAlive(ep.pid)) throw new Error('daemon offline');
  return new Promise((resolve, reject) => {
    let route = '/rpc';
    if (method === 'state') route = '/state?hours=' + encodeURIComponent(args ?? 24);
    if (method === 'progress') route = '/progress' + (args ? '?taskId=' + encodeURIComponent(args) : '');
    const req = http.request({ hostname: '127.0.0.1', port: ep.port, path: route, method: route === '/rpc' ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + ep.key } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const reply = JSON.parse(body);
          if (res.statusCode !== 200) throw Error(reply.error || 'daemon request failed');
          resolve(reply);
        } catch (e) { reject(e); }
      });
    });
    if (method === 'ping') req.setTimeout(4000, () => req.destroy(Error('daemon ping timed out')));
    req.on('error', reject);
    req.end(route === '/rpc' ? JSON.stringify({ method, args, actorSessionId }) : undefined);
  });
}

async function connect() {
  const ep = readEndpoint();
  const info = await request(ep, 'ping');
  if (ep.startedAt !== info.startedAt || ep.pid !== info.pid) throw new Error('supervisor identity mismatch');
  return { ep, info };
}
let starting;
export function ensureSupervisor() {
  return starting ??= start().finally(() => { starting = null; });
}
export function reviveDaemon() {
  if (fs.existsSync(endpoint)) return ensureSupervisor();
}
async function start() {
  try { return (await connect()).info; } catch { /* acquire the kernel lock in the child */ }
  const child = spawn(process.execPath, [daemonFile], { detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  let failure;
  child.on('error', e => { failure = e; });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await sleep(80);
    if (failure) throw failure;
    try { return (await connect()).info; } catch { /* another starter may hold the lock */ }
  }
  throw new Error('supervisor failed to publish a responsive endpoint');
}
export async function call(method, args, actorSessionId) {
  await ensureSupervisor();
  return request(readEndpoint(), method, args, actorSessionId);
}
export const supervisorStatus = () => call('status');
export async function postTask(spec) {
  const info = await ensureSupervisor();
  if (spec.mode && spec.mode !== 'single' && !info.taskModes?.includes(spec.mode)) throw Error('daemon does not support requested mode; drain and upgrade it');
  if ((spec.steps || spec.targets)?.some?.(n => n?.steps || n?.targets) && !(info.taskDepth >= 2))
    throw Error('daemon does not support nested tasks; drain and upgrade it');
  if (spec.wakeTarget && !info.controlVersion) throw Error('drain and upgrade the daemon for wake routing');
  return request(readEndpoint(), 'post', {...spec,parentId:process.env.DSH_BRIDGE_PARENT_RUN || spec.parentId});
}
export const taskReport = ({ since = 0, scope = 'all', sessionId, controlSince = 0 } = {}) => call('report', {since,scope,sessionId,controlSince});
export const ackTasks = (cursorOrId, actor) => call('ack', cursorOrId, actor);
export const taskProgress = id => call('progress', id);
export const pause = (actor,taskId) => call('pause', taskId, actor);
export const resume = (actor,taskId) => call('resume', taskId, actor);
export async function peekSupervisor(method = 'ping') {
  try { return await request(readEndpoint(), method); } catch { return { online: false }; }
}
export async function stopSupervisor() {
  let ep;
  try { ({ ep } = await connect()); } catch { return { online: false }; }
  const reply = await request(ep, 'stop');
  if (reply.draining) return reply;
  for (let i=0; i<80 && isProcessAlive(ep.pid); i++) await sleep(50);
  return reply;
}
