import { spawn } from 'node:child_process';
import { acpClient } from './runtime.mjs';
import { request, terminate } from './sessions.mjs';
import { compact } from './supervisor-rules.mjs';

export async function runNative(provider, record, { timeoutMs, signal, streamText, onSpawn }) {
  const args = [...provider.invocation.prefix, ...(provider.args || []), '--profile', provider.profile || 'acp'];
  const child = spawn(provider.invocation.command, args, { cwd:record.cwd, windowsHide:true, stdio:'pipe',
    env:{...process.env,...provider.env,DSH_AGENT_BRIDGE_WORKER:'1',DSH_BRIDGE_PARENT_RUN:record.id} });
  const session = { child, pid:child.pid, agent:record.agent };
  session.exited = new Promise(resolve => child.once('close', () => { session.dead = true; resolve(); }));
  let id, result = '', usage = null, timedOut = false, stopping;
  session.client = acpClient(child, timeoutMs, {
    onUpdate({sessionId,update}) {
      if (!id || sessionId !== id) return;
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        result += update.content.text;
        streamText(update.content.text);
      }
      if (update?.sessionUpdate === 'usage_update') usage = update;
    },
    onRequest(method) {
      if (method === 'session/request_permission') return {outcome:{outcome:'cancelled'}};
    },
  });
  const stop = () => stopping ??= terminate(session);
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
  signal.addEventListener('abort',stop,{once:true});
  try {
    onSpawn(child.pid ?? null);
    await request(session,'initialize',{protocolVersion:1,clientCapabilities:{}},timeoutMs);
    const opened = await request(session,'session/new',{cwd:record.cwd,mcpServers:[]},timeoutMs);
    id = opened?.sessionId;
    if (!id) throw Error('session/new returned no sessionId');
    const opt = opened.configOptions?.find(o => o.category === 'model');
    if (record.model && record.model !== (opt?.currentValue ?? opened.models?.currentModelId)) {
      if (opt) await request(session,'session/set_config_option',{sessionId:id,configId:opt.id,value:record.model},timeoutMs);
      else await request(session,'session/set_model',{sessionId:id,modelId:record.model},timeoutMs);
    }
    const reply = await request(session,'session/prompt',{sessionId:id,prompt:[{type:'text',text:record.prompt}]},timeoutMs);
    const reason = reply?.stopReason;
    const status = reason === 'end_turn' ? 'completed' : reason === 'cancelled' ? 'stopped' : 'failed';
    return {result,patch:{sessionId:id,status,stopReason:reason,usage:reply?.usage ?? usage,
      error:status === 'completed' ? null : 'DSH ACP stop: ' + (reason || 'missing stopReason')}};
  } catch (e) {
    const status = timedOut || e.code === 'ETIMEDOUT' ? 'timeout' : signal.aborted ? 'stopped' : 'failed';
    return {result,patch:{status,usage,timedOut:status === 'timeout',error:'DSH ACP: ' + compact(e.message)}};
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort',stop);
    await stop();
  }
}
