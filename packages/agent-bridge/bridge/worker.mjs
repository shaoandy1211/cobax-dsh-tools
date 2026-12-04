#!/usr/bin/env node
/** Detached run worker: executes one run record and exits. */
import { readRun, executeRun, finishRun } from './bridge.mjs';
import fs from 'node:fs';

process.env.DSH_AGENT_BRIDGE_WORKER = '1';
const argv = process.argv.slice(2);
const i = argv.indexOf('--run');
if (i < 0) { console.error('usage: worker.mjs --run <runId>'); process.exit(2); }
const runId = argv[i + 1];

try {
  if (process.send) {
    await new Promise((resolve, reject) => {
      process.once('message', resolve);
      process.once('disconnect', () => reject(new Error('worker startup disconnected')));
      process.send('ready');
    });
  }
  const record = readRun(runId);
  if (record.supervised) {
    if (record.status !== 'queued') process.exit(0);
    try { fs.writeFileSync(record.promptFile + '.claimed', String(process.pid), { flag:'wx' }); }
    catch (e) { if (e.code === 'EEXIST') process.exit(0); throw e; }
  }
  const prompt = fs.readFileSync(record.promptFile, 'utf8');
  const timeoutMs = record.timeoutMs ?? Number(process.env.AGENT_BRIDGE_RUN_TIMEOUT_MS || 3600000);
  const result = await executeRun({ ...record, prompt }, { timeoutMs });
  process.exit(result.status === 'completed' ? 0 : 1);
} catch (e) {
  const message = e?.stack || e?.message || String(e);
  console.error(message);
  try {
    if (!readRun(runId).endedAt) await finishRun(runId, { status: 'failed', error: message.slice(0, 2000) });
  } catch { /* record may already be finalized */ }
  process.exit(1);
}
