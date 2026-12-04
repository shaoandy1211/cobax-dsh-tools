import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { dataDir } from './sessions.mjs';
import { endpointFile } from './wake.mjs';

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

function latestAgent(agents) {
  const ranked = agents.list().filter(a => a.session.header.origin !== 'subagent').map(agent => {
    const s = agent.session;
    return { agent, time: s.eventAt(s.seq - 1)?.time ?? s.header.createdAt };
  });
  ranked.sort((a, b) => b.time - a.time || a.agent.session.id.localeCompare(b.agent.session.id));
  return ranked[0]?.agent;
}

export function startWakeHost(ctx) {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const receipts = path.join(dataDir, 'wake-receipts');
  let closed = false;
  const server = http.createServer(async (req, res) => {
    const reply = (code, body = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.url !== '/wake' || req.method !== 'POST') return reply(404);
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
      const { sessionId, text, meta } = body;
      if (typeof text !== 'string' || !text.trim() || (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId))) return reply(400);
      const id = meta?.eventId;
      if (id !== undefined && (typeof id !== 'string' || !id || id.length > 160)) return reply(400);
      const receipt = id && path.join(receipts, createHash('sha256').update(id).digest('hex'));
      const prior = () => {
        const saved = JSON.parse(fs.readFileSync(receipt, 'utf8'));
        return saved.ok ? reply(200, saved) : reply(503);
      };
      if (receipt && fs.existsSync(receipt)) return prior();
      let agent = sessionId ? ctx.agents.get(sessionId) : latestAgent(ctx.agents);
      if (!agent && sessionId) agent = (await ctx.sessionController.resolveAgent(sessionId)).agent;
      if (!agent || agent.session.header.origin === 'subagent') return reply(409);
      const message = (await factory)({ content: [{ type: 'text', text }], source: { kind: 'dsh-agent-bridge' } });
      if (closed) return reply(503);
      if (receipt) {
        try { fs.writeFileSync(receipt, '{}', { flag: 'wx', mode: 0o600, flush: true }); }
        catch (e) { if (e.code === 'EEXIST') return prior(); throw e; }
      }
      // Reserve before admission. An ambiguous crash/flush leaves the durable inbox available.
      agent.followup(message);
      if (!await ctx.sessions.flush(agent.session)) {
        console.warn('[agent-bridge] wake flush had no persistence listener');
        return reply(503);
      }
      const ack = { ok: true, sessionId: agent.session.id };
      if (receipt) {
        fs.writeFileSync(receipt + '.tmp', JSON.stringify(ack), { mode: 0o600 });
        fs.renameSync(receipt + '.tmp', receipt);
      }
      reply(200, ack);
    } catch (e) {
      console.warn('[agent-bridge] wake delivery failed:', e.code || e.name);
      reply(e instanceof SyntaxError ? 400 : 503);
    }
  });
  server.on('error', e => console.warn('[agent-bridge] wake unavailable:', e.code || e.name));
  const factory = messageFactory();
  factory.then(create => {
    if (closed) return;
    if (typeof create !== 'function') throw Error('missing createUserMessage');
    fs.mkdirSync(receipts, { recursive: true, mode: 0o700 });
    server.listen(0, '127.0.0.1', () => {
      if (closed) return;
      const tmp = endpointFile + '.' + randomBytes(8).toString('hex') + '.tmp';
      try {
        fs.writeFileSync(tmp, JSON.stringify({ port: server.address().port, token, pid: process.pid,
          startedAt: new Date().toISOString() }), { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, endpointFile);
      } catch (e) {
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
    try {
      if (JSON.parse(fs.readFileSync(endpointFile, 'utf8')).token === token) fs.unlinkSync(endpointFile);
    } catch { /* stale or replaced discovery */ }
  };
}
