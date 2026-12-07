#!/usr/bin/env node
/** dsh-agent-bridge CLI — layer 1 interface, also usable by any harness. */
import {
  listModels, startRun, waitRun, readRun, runTree, stopRun, listNotifications, ackNotifications, agentStatus, runMcpServer, accountUsage, version,
} from './bridge.mjs';

import fs from 'node:fs';
import * as supervisor from './supervisor.mjs';

const argv = process.argv.slice(2);
const command = argv[0] || 'help';

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { rest.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i++; }
      else flags[key] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

function out(value) {
  if (typeof value === 'string') process.stdout.write(value + '\n');
  else process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function printModels(catalog) {
  for (const [id,entry] of Object.entries(catalog)) {
    if (id === 'preferences') { out('preferences ' + JSON.stringify(entry)); continue; }
    if (typeof entry === 'string') { out(entry); continue; }
    out('# ' + id + ' (' + entry.type + ', ' + (entry.available ? 'available' : entry.reason) + ')');
    if (Object.keys(entry.modelMeta).length) out('  modelMeta ' + JSON.stringify(entry.modelMeta));
    for (const m of entry.models) out('  ' + m.id + (m.multiplier === undefined ? '' : ' [' + m.multiplier + 'x]'));
  }
}

async function main() {
  const { flags, rest } = parseFlags(argv.slice(1));
  switch (command) {
    case 'help':
      out([
        'dsh-agent-bridge ' + version,
        '',
        'commands:',
        '  agents                          channel availability',
        '  usage                           remaining quota/credits for copilot/codex/kimi',
        '  models [--refresh]              model catalog (copilot via ACP)',
        '  run --agent <a> --prompt <p>    start a run (--model --effort --cwd --mode --parent --title --sync)',
        '  status [runId]                  show supervisor availability or read a run record',
        '  wait <runId> [--timeout <ms>]   wait for completion',
        '  tree [--hours <h>]              Aerial-style run tree',
        '  stop <runId>                    stop a running run',
        '  sessions [list]                 list the shared ACP sessions',
        '  supervisor start|stop [taskId]|status|pause|resume',
        '  supervisor post [file|-] [--mode single|chain|parallel|escalate]   read task JSON',
        '  supervisor report [--since N] [--scope all|session --session ID] | progress [taskId]',
        '  notifications [list] [--unread] [--limit N]',
        '  notifications ack <runId|all>   acknowledge notifications',
        '  run --agent <a> --session --prompt <p>   use pooled ACP',
        '  mcp                             run as an MCP stdio server',
      ].join('\n'));
      return;
    case 'agents':
      out(await agentStatus());
      return;
    case 'supervisor': {
      const [action = 'status', arg] = rest;
      const methods = { start: supervisor.ensureSupervisor, stop: arg ? () => supervisor.call('stopTask',arg) : supervisor.stopSupervisor, status: supervisor.supervisorStatus,
        pause: supervisor.pause, resume: supervisor.resume, progress: () => supervisor.taskProgress(arg),
        report: () => supervisor.taskReport({ since: Number(flags.since ?? 0), scope:flags.scope,sessionId:flags.session }),
        post: () => supervisor.postTask({...JSON.parse(fs.readFileSync(arg && arg !== '-' ? arg : 0, 'utf8').replace(/^\uFEFF/, '')), ...(flags.mode ? {mode:flags.mode} : {})}) };
      if (!Object.hasOwn(methods, action)) throw new Error('unknown supervisor command');
      out(await methods[action]());
      return;
    }
    case 'sessions':
      if (rest.length && rest[0] !== 'list') throw new Error('expected sessions list');
      out(await supervisor.call('sessions'));
      return;
    case 'notifications':
      if (rest[0] === 'ack') out(await ackNotifications(rest[1]));
      else if (!rest.length || rest[0] === 'list') out(await listNotifications({ unreadOnly: !!flags.unread, limit: Number(flags.limit ?? 100) }));
      else throw new Error('expected notifications list or ack');
      return;
    case 'usage':
      out(await accountUsage());
      return;
    case 'models': {
      const catalog = await listModels({ refresh: !!flags.refresh });
      if (flags.json) out(catalog);
      else printModels(catalog);
      return;
    }
    case 'run': {
      const prompt = flags.prompt ?? rest.join(' ');
      if (!flags.agent) throw new Error('missing --agent (choose an id from models)');
      if (!prompt) throw new Error('missing --prompt');
      const result = await startRun({
        agent: flags.agent,
        sessionKey: flags.session,
        prompt,
        model: flags.model,
        effort: flags.effort,
        cwd: flags.cwd || process.cwd(),
        mode: flags.mode === 'plan' ? 'plan' : 'agent',
        parentId: flags.parent || null,
        title: flags.title,
        runMode: flags.sync ? 'sync' : 'async',
      });
      out(result);
      return;
    }
    case 'status':
      out(rest.length ? await readRun(rest[0]) : await supervisor.peekSupervisor());
      return;
    case 'wait': {
      const record = await waitRun(rest[0], { timeoutMs: Number(flags.timeout ?? 300000) });
      out(record);
      return;
    }
    case 'tree':
      out(await runTree({ includeFinishedHours: Number(flags.hours ?? 24) }));
      return;
    case 'stop':
      out(await stopRun(rest[0]));
      return;
    case 'mcp':
      runMcpServer();
      return;
    default:
      throw new Error('unknown command: ' + command);
  }
}

main().catch((e) => { console.error('error:', e.message); process.exit(1); });
