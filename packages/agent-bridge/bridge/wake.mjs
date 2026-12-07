import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { compact as line } from './supervisor-rules.mjs';
import { dataDir } from './paths.mjs';

export const endpointFile = path.join(dataDir, 'wake.endpoint');

export const hostsDir = path.join(dataDir,'wake-hosts');
function liveEndpoints() {
  let names;
  try { names = fs.readdirSync(hostsDir); } catch { return []; }
  const endpoints = [];
  for (const name of names) {
    if (!/^[0-9]+-[0-9a-f]{16}\.json$/.test(name)) continue;
    const file = path.join(hostsDir,name);
    try {
      const ep = JSON.parse(fs.readFileSync(file,'utf8'));
      if (!Number.isSafeInteger(ep.pid) || ep.pid < 1) continue;
      process.kill(ep.pid,0);
      endpoints.push(ep);
    } catch (error) {
      if (error.code === 'ESRCH') { try { fs.unlinkSync(file); } catch { /* another reader swept it */ } }
    }
  }
  return endpoints;
}

export const wakeTargetSchema = {oneOf:[
  {enum:['origin','active','all']}, {type:'array',minItems:1,items:{type:'string',minLength:1}}
]};
export function validateWakeTarget(target) {
  if (target === undefined || ['origin','active','all'].includes(target)) return;
  if (!Array.isArray(target) || !target.length || target.some(s => typeof s !== 'string' || !s.trim()))
    throw Error('invalid wakeTarget');
}

export function leadOrigin(exec,fallback) {
  const session = exec?.agent?.session;
  if (session?.header?.origin === 'subagent' || process.env.DSH_AGENT_BRIDGE_WORKER === '1') return { wakeRequested: false, originSessionId: null };
  if (!session?.id && !fallback) console.warn('[agent-bridge] Lead session ID unavailable; using latest active Lead');
  return { wakeRequested: true, originSessionId: session?.id ?? fallback ?? null };
}

export async function deliverWake({ originSessionId, wakeTarget = 'origin', wakeRecipients, taskId, title, runId, runIds, failures, status, summary, file, startedAt, endedAt, eventId }, saveRecipients) {
  const elapsed = Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000));
  const label = { completed: '完成', failed: '失败', blocked: '阻塞' }[status];
  const text = [
    `【协作桥】任务 ${line([taskId, title].filter(Boolean).join(' / '), 120)} 已${label}（run ${runId || runIds?.join(', ') || '未启动'}，耗时 ${elapsed} 秒）。`,
    '结果摘要：' + (line(summary, 240) || status),
    ...(failures ? ['失败节点：'+(failures.map(f => f.nodeId+' '+line(f.summary,80)).join(' | ') || '无')] : []),
    '结果文件：' + file.replace(/[\r\n]/g, ' '),
    '请立即收口/继续下一步。',
  ].join('\n');
  eventId ??= runId ? 'run:' + runId : 'task:' + taskId;
  const hosts = liveEndpoints(), attached = new Map();
  if (hosts.length > 1) {
    const inventories = await Promise.all(hosts.map(ep => attempt('/wake-targets',{wakeTarget:'all'},
      reply => reply.sessions,ep)));
    for (const [i,rows] of inventories.entries()) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!attached.has(row.id) || row.time > attached.get(row.id).time)
          attached.set(row.id,{ep:hosts[i],time:row.time});
      }
    }
  }
  const ranked = [...attached].sort(([a,x],[b,y]) => y.time-x.time || a.localeCompare(b)).map(([id]) => id);
  let recipients = wakeRecipients;
  if (!recipients) {
    if (wakeTarget === 'origin') recipients = [originSessionId || ranked[0] || null];
    else if (Array.isArray(wakeTarget)) recipients = [...new Set(wakeTarget)];
    else if (ranked.length) recipients = wakeTarget === 'active' ? ranked.slice(0,1) : ranked;
    else {
      const route = await attempt('/wake-targets',{wakeTarget},reply => {
        if (!Array.isArray(reply.sessionIds) || !reply.sessionIds.length ||
            !reply.sessionIds.every(id => typeof id === 'string' && id)) throw Error('invalid recipients');
        return [...new Set(reply.sessionIds)];
      },hosts[0]);
      if (!Array.isArray(route)) return route;
      recipients = route;
    }
    if (wakeTarget !== 'origin') saveRecipients?.(recipients);
  }
  const deliveries = [];
  for (const sessionId of recipients) {
    if (recipients.length > 1) {
      const start = Math.max(Date.now(), nextFanout);
      nextFanout = start + 200;
      await delay(Math.max(0,start-Date.now()));
    }
    const attachedHost = attached.get(sessionId)?.ep;
    const candidates = attachedHost ? [attachedHost] : hosts.length ? hosts : [undefined];
    let outcome;
    for (const ep of candidates) {
      outcome = await attempt('/wake',{sessionId:sessionId || undefined,text,
        meta:{eventId,status,perSession:wakeTarget !== 'origin'}},(reply,attempts) => {
        if (!reply.ok || !reply.sessionId || (sessionId && reply.sessionId !== sessionId)) throw Error('invalid receipt');
        return {state:'delivered',sessionId:reply.sessionId,attempts,at:new Date().toISOString()};
      },ep);
      if (outcome.state === 'delivered') break;
    }
    deliveries.push({...outcome,sessionId:outcome.sessionId || sessionId});
  }
  if (deliveries.length === 1) return deliveries[0];
  return {state:deliveries.every(d => d.state === 'delivered') ? 'delivered' : 'queued',deliveries,at:new Date().toISOString()};
}

let nextFanout = 0;
async function attempt(route, payload, accept, endpoint) {
  let reason;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { port, token } = endpoint || JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/.test(token)) throw Error('invalid endpoint');
      const res = await fetch('http://127.0.0.1:' + port + route, {
        method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),
        headers:{authorization:'Bearer ' + token,'content-type':'application/json'},body:JSON.stringify(payload),
      });
      if (!res.ok) throw Error('HTTP ' + res.status);
      return accept(await res.json(),attempt);
    } catch (e) {
      reason = e.code || (e.message?.startsWith('HTTP ') ? e.message : 'wake unavailable');
      if (attempt < 3) await delay(attempt * 150);
    }
  }
  return {state:'queued',reason,attempts:3,at:new Date().toISOString()};
}
