import { transportEnv } from './providers.mjs';

// Buffer incomplete transport lines across arbitrary stdout or network chunks.
function lines(consume) {
  let pending = '';
  return chunk => {
    pending += chunk;
    const parts = pending.split('\n');
    pending = parts.pop();
    for (const part of parts) consume(part.replace(/\r$/, ''));
  };
}

export function jsonlOutput(streamText) {
  let deltas = '', final, usage = null, error;
  const feed = lines(line => {
    if (error || !line.trim()) return;
    try {
      const event = JSON.parse(line);
      if (event.type === 'usage' && event.usage && typeof event.usage === 'object' && !Array.isArray(event.usage)) {
        usage = { ...usage, ...event.usage };
      } else if (event.type === 'delta' && typeof event.text === 'string') {
        deltas += event.text;
        streamText(event.text);
      } else if (event.type === 'result' && typeof event.text === 'string') {
        final = event.text;
        if (!deltas) streamText(final);
      } else throw Error();
    } catch { error = 'invalid generic-cli JSONL event'; }
  });
  return { feed, finish() {
    feed('\n');
    return { result:final ?? deltas, usage, error };
  } };
}

export async function chatCompletion(p, record, {signal, timeoutMs, streamText}) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, deadline]);
  const headers = { 'content-type':'application/json', accept:'text/event-stream' };
  if (p.apiKeyEnv) headers.authorization = 'Bearer ' + (transportEnv(p)[p.apiKeyEnv] ?? process.env[p.apiKeyEnv]);
  let result = '', usage = null, done = false, finished = false;
  const acceptUsage = value => {
    if (value) usage = { ...value, totalTokens:value.total_tokens ?? value.totalTokens };
  };
  try {
    const response = await fetch(p.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method:'POST', headers, signal:combined, redirect:'error',
      body:JSON.stringify({ model:record.model ?? undefined, messages:[{role:'user', content:record.prompt}],
        stream:p.capabilities.streaming, ...(p.capabilities.streaming ? {stream_options:{include_usage:true}} : {}) }),
    });
    if (!response.ok) throw Error('HTTP ' + response.status);
    if (!p.capabilities.streaming) {
      let reply;
      try { reply = await response.json(); } catch { throw Error('invalid chat completion JSON'); }
      const content = reply?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw Error('missing chat completion text');
      result = content;
      streamText(result);
      acceptUsage(reply.usage);
      return { result, patch:{status:'completed', usage, error:null} };
    }
    if (!response.headers.get('content-type')?.includes('text/event-stream')) throw Error('expected an SSE response');
    let data = [];
    const feed = lines(line => {
      if (done) return;
      if (line.startsWith('data:')) { data.push(line.slice(5).replace(/^ /,'')); return; }
      if (line || !data.length) return;
      const payload = data.join('\n');
      data = [];
      if (payload.trim() === '[DONE]') { done = true; return; }
      let chunk;
      try { chunk = JSON.parse(payload); } catch { throw Error('invalid SSE JSON'); }
      if (chunk?.error || !Array.isArray(chunk?.choices)) throw Error('invalid chat completion chunk');
      const choice = chunk.choices[0];
      const delta = choice?.delta?.content;
      if (typeof delta === 'string') { result += delta; streamText(delta); }
      if (choice?.finish_reason) finished = true;
      acceptUsage(chunk.usage);
    });
    for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
      feed(part);
      if (done) break;
    }
    feed('\n\n');
    if (!finished && !done) throw Error('incomplete SSE response');
    return { result, patch:{ status:'completed', usage, error:null } };
  } catch (e) {
    const status = signal.aborted ? 'stopped' : deadline.aborted ? 'timeout' : 'failed';
    return { result, patch:{status, timedOut:status === 'timeout', usage, error:status === 'failed' ? e.message : status} };
  }
}
