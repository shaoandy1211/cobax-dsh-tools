import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { compact as line } from './supervisor-rules.mjs';
import { dataDir } from './paths.mjs';

export const endpointFile = path.join(dataDir, 'wake.endpoint');

export function leadOrigin(exec) {
  const session = exec?.agent?.session;
  if (session?.header?.origin === 'subagent' || process.env.DSH_AGENT_BRIDGE_WORKER === '1') return { wakeRequested: false, originSessionId: null };
  if (!session?.id) console.warn('[agent-bridge] Lead session ID unavailable; using latest active Lead');
  return { wakeRequested: true, originSessionId: session?.id ?? null };
}

export async function deliverWake({ originSessionId, taskId, title, runId, runIds, failures, status, summary, file, startedAt, endedAt, eventId }) {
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
  const body = JSON.stringify({ sessionId: originSessionId || undefined, text, meta: { eventId, status } });
  let reason;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { port, token } = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/.test(token)) throw Error('invalid endpoint');
      const res = await fetch('http://127.0.0.1:' + port + '/wake', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body,
      });
      if (!res.ok) throw Error('HTTP ' + res.status);
      const reply = await res.json();
      if (reply.ok !== true || !reply.sessionId || (originSessionId && reply.sessionId !== originSessionId)) throw Error('invalid receipt');
      return { state: 'delivered', sessionId: reply.sessionId, attempts: attempt, at: new Date().toISOString() };
    } catch (e) {
      reason = e.code || (e.message?.startsWith('HTTP ') ? e.message : 'wake unavailable');
      if (attempt < 3) await delay(attempt * 150);
    }
  }
  return { state: 'queued', reason, attempts: 3, at: new Date().toISOString() };
}
