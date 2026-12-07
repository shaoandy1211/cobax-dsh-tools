import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { dataDir } from './paths.mjs';
import { call } from './supervisor.mjs';
import { endpointFile, hostsDir } from './wake.mjs';

async function messageFactory() {
  try { return (await import('@deepseek-ai/dsh-llm')).createUserMessage; }
  catch {
    // Desktop installs bundles outside the immutable Host module tree.
    const anchor = process.resourcesPath
      ? path.join(process.resourcesPath, 'app.asar', 'dsh', 'package.json') : process.argv[1];
    const entry = createRequire(path.resolve(anchor)).resolve('@deepseek-ai/dsh-llm');
    return (await import(pathToFileURL(entry).href)).createUserMessage;
  }
}

const humanMessage = event => event.type === 'user/message' &&
  (!event.data?.source?.kind || event.data.source.kind === 'user');

export function startWakeHost(ctx, factory = messageFactory()) {
  const activity = new Map();
  ctx.on?.('session/event',(session,event) => {
    if (session.header.origin !== 'subagent' && humanMessage(event)) activity.set(session.id,event.time ?? Date.now());
  });
  ctx.on?.('session/disposed',session => activity.delete(session.id));
  function leads() {
    return ctx.agents.list().filter(a => a.session.header.origin !== 'subagent').map(a => {
      const s = a.session;
      if (!activity.has(s.id)) {
        const last = s.snapshotEvents?.().findLast(humanMessage);
        activity.set(s.id,last?.time ?? s.header.createdAt);
      }
      return {id:s.id,time:activity.get(s.id)};
    }).sort((a,b) => b.time-a.time || a.id.localeCompare(b.id));
  }
  const token = randomBytes(32).toString('hex');
  const registration = path.join(hostsDir,process.pid+'-'+randomBytes(8).toString('hex')+'.json');
  const expected = Buffer.from('Bearer ' + token);
  let closed = false;
  const server = http.createServer(async (req, res) => {
    const reply = (code, body = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (!['/wake','/wake-targets'].includes(req.url) || req.method !== 'POST') return reply(404);
    const auth = Buffer.from(req.headers.authorization || '');
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reply(403);
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16384) return reply(413);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400);
      if (req.url === '/wake-targets') {
        if (!['active','all'].includes(body.wakeTarget)) return reply(400);
        const sessions = leads();
        const selected = body.wakeTarget === 'active' ? sessions.slice(0,1) : sessions;
        return reply(200,{sessions:selected,sessionIds:selected.map(s => s.id)});
      }
      const { sessionId, text, meta } = body;
      if (typeof text !== 'string' || !text.trim() || (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId))) return reply(400);
      const id = meta?.eventId;
      if (id !== undefined && (typeof id !== 'string' || !id || id.length > 160)) return reply(400);
      const receipt = id && createHash('sha256').update(meta.perSession ? JSON.stringify([id,sessionId]) : id).digest('hex');
      const prior = saved => saved.ok ? reply(200,saved) : reply(503);
      if (receipt) {
        const saved = await call('wakeReceipt',['read',receipt]);
        if (saved) return prior(saved);
      }
      let agent = sessionId ? ctx.agents.get(sessionId) : ctx.agents.get(leads()[0]?.id);
      if (!agent && sessionId) agent = (await ctx.sessionController.resolveAgent(sessionId)).agent;
      if (!agent || agent.session.header.origin === 'subagent') return reply(409);
      const message = (await factory)({ content: [{ type: 'text', text }], source: { kind: 'dsh-agent-bridge' } });
      if (closed) return reply(503);
      if (receipt) {
        const claim = await call('wakeReceipt',['reserve',receipt]);
        if (!claim.created) return prior(claim.receipt);
      }
      // Reserve before admission. An ambiguous crash/flush leaves the durable inbox available.
      agent.followup(message);
      if (!await ctx.sessions.flush(agent.session)) {
        console.warn('[agent-bridge] wake flush had no persistence listener');
        return reply(503);
      }
      const ack = { ok: true, sessionId: agent.session.id };
      if (receipt) await call('wakeReceipt',['confirm',receipt,ack]);
      reply(200, ack);
    } catch (e) {
      console.warn('[agent-bridge] wake delivery failed:', e.code || e.name);
      reply(e instanceof SyntaxError ? 400 : 503);
    }
  });
  server.on('error', e => console.warn('[agent-bridge] wake unavailable:', e.code || e.name));
  Promise.resolve(factory).then(create => {
    if (closed) return;
    if (typeof create !== 'function') throw Error('missing createUserMessage');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    server.listen(0, '127.0.0.1', () => {
      if (closed) return;
      const tmp = endpointFile + '.' + randomBytes(8).toString('hex') + '.tmp';
      try {
        fs.writeFileSync(tmp, JSON.stringify({ port: server.address().port, token, pid: process.pid,
          startedAt: new Date().toISOString() }), { mode: 0o600, flag: 'wx' });
        fs.mkdirSync(hostsDir,{recursive:true,mode:0o700});
        fs.copyFileSync(tmp,registration,fs.constants.COPYFILE_EXCL);
        fs.renameSync(tmp, endpointFile);
      } catch (e) {
        fs.rmSync(registration,{force:true});
        server.close();
        if (e.code !== 'EEXIST') fs.rmSync(tmp, { force: true });
        console.warn('[agent-bridge] wake discovery unavailable:', e.code);
      }
    });
  }).catch(e => console.warn('[agent-bridge] wake setup unavailable:', e.code || e.name));
  return () => {
    closed = true;
    server.close();
    server.closeAllConnections();
    fs.rmSync(registration,{force:true});
    try {
      if (JSON.parse(fs.readFileSync(endpointFile, 'utf8')).token === token) fs.unlinkSync(endpointFile);
    } catch { /* stale or replaced discovery */ }
  };
}
