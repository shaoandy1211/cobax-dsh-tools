/**
 * DSH host plugin: multi-agent bridge.
 *
 * The plugin contributes a delegation policy and:
 *   1. tools — agent_models / agent_run / agent_wait / agent_status / agent_tree / agent_stop / agent_tail / agent_steer / agent_nudge / agent_inbox / agent_usage;
 *   2. a loopback HTTP endpoint that feeds the composer Aerial dock;
 *   3. the client dock itself (see client.js).
 *
 * The standalone `dsh-agent-bridge` module owns channel discovery, model
 * catalogs, run records, the run tree and quota reads.
 */
import { startWakeHost } from './bridge/wake-host.mjs'
import { leadOrigin } from './bridge/wake.mjs'
import http from 'node:http'
import fs from 'node:fs'
import { POLICY } from './bridge/delegation-policy.mjs'
import { dataDir } from './bridge/sessions.mjs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const inject = ['tools', 'systemPrompt']

const DEFAULT_BRIDGE = fileURLToPath(new URL('./bridge/bridge.mjs', import.meta.url))
const DEFAULT_USAGE = fileURLToPath(new URL('./bridge/usage.mjs', import.meta.url))
const RUNS_DIR = path.join(dataDir, 'runs')

function json(value) {
  return JSON.stringify(value, null, 2)
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function readTailLine(file, max = 180) {
  try {
    const fd = fs.openSync(file, 'r')
    let text
    try {
      const size = fs.fstatSync(fd).size, buf = Buffer.alloc(Math.min(4096, size))
      text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, size - buf.length))
    } finally { fs.closeSync(fd) }
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
    const last = lines.length > 0 ? lines[lines.length - 1] : ''
    return last.length > max ? last.slice(0, max) + '…' : last
  } catch { return '' }
}

function listRuns() {
  let names = []
  try { names = fs.readdirSync(RUNS_DIR) } catch { return [] }
  const runs = []
  for (const name of names) {
    const record = readJson(path.join(RUNS_DIR, name, 'record.json'))
    if (record) runs.push(record)
  }
  return runs
}

function buildList(includeFinishedHours = 24) {
  const runs = listRuns()
  const cutoff = Date.now() - includeFinishedHours * 3600_000
  for (const run of runs) {
    if (run.status === 'running') run.lastLine = readTailLine(run.outputFile)
  }
  const live = runs
    .filter((run) => run.status === 'running' || run.status === 'queued')
    .sort((a, b) => Date.parse(a.startedAt || 0) - Date.parse(b.startedAt || 0))
  const finished = runs
    .filter((run) => run.status !== 'running' && run.status !== 'queued')
    .filter((run) => !run.endedAt || Date.parse(run.endedAt) >= cutoff)
    .sort((a, b) => Date.parse(b.endedAt || b.startedAt || 0) - Date.parse(a.endedAt || a.startedAt || 0))
  return {
    live,
    finished,
    summary: {
      active: live.length,
      completed: runs.filter((run) => run.status === 'completed').length,
      failed: runs.filter((run) => run.status === 'failed' || run.status === 'timeout').length,
      aiCredits: Math.round(runs.reduce((sum, run) => sum + (run.usage?.aiCredits || 0), 0) * 100) / 100,
      estimatedCredits: Math.round(runs.reduce((sum, run) => sum + (run.estimatedCredits || 0), 0) * 100) / 100,
    },
    generatedAt: new Date().toISOString(),
  }
}

function textTool(name, description, parameters, execute, { concurrencySafe = true } = {}) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => concurrencySafe,
    execute,
  }
}

function formatCopilot(copilot) {
  if (!copilot?.available) return 'Copilot: unavailable — ' + (copilot?.reason ?? 'unknown')
  const quota = copilot.quota
  if (!quota) return `Copilot (${copilot.plan ?? '?'}): no premium-interaction quota reported`
  const reset = quota.resetDate ? String(quota.resetDate).slice(0, 10) : '?'
  return `Copilot (${copilot.plan ?? '?'}): ${quota.remaining}/${quota.entitlement} credits left`
    + ` (${quota.percentRemaining}%) · used ${quota.used} · monthly reset ${reset}`
    + (quota.overagePermitted ? ' · overage allowed' : '')
}

function formatCodex(codex) {
  if (!codex?.available) return 'Codex: unavailable — ' + (codex?.reason ?? 'unknown')
  const parts = [`Codex (${codex.planType ?? '?'})`]
  if (codex.primary) {
    const reset = codex.primary.resetsAt
      ? new Date(codex.primary.resetsAt * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
      : '?'
    const hours = codex.primary.windowDurationMins ? Math.round(codex.primary.windowDurationMins / 60) + 'h' : '?'
    parts.push(`${codex.primary.usedPercent}% used of the ${hours} window · resets ${reset}`)
  }
  if (codex.credits) {
    parts.push(codex.credits.unlimited ? 'credits unlimited' : `credit balance ${codex.credits.balance}`)
  }
  return parts.join(' · ')
}

function formatKimi(kimi) {
  if (!kimi?.available) return 'Kimi: unavailable — ' + (kimi?.reason ?? 'unknown')
  return 'Kimi: ' + (typeof kimi.data === 'string' ? kimi.data.slice(0, 800) : JSON.stringify(kimi.data).slice(0, 1200))
}

export function apply(ctx, config) {
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'delegation:policy',
    order: 900,
    interpolate: false,
    text: POLICY,
  }), 'delegation-policy: section')

  // Nest the service dependency so lightweight profiles keep all bridge tools.
  if (ctx.inject) ctx.inject(['agents', 'sessions', 'sessionController'], wakeCtx => {
    wakeCtx.effect(() => startWakeHost(wakeCtx), 'agent-bridge: wake')
  })
  if (!ctx.get?.('sessionController')) console.warn('[agent-bridge] wake waiting for Host session services')

  const bridgePath = config?.bridgePath ?? DEFAULT_BRIDGE
  const usageModule = config?.usageModule ?? DEFAULT_USAGE
  const port = Number(config?.port ?? 39520)

  let bridgePromise
  const loadBridge = () => {
    bridgePromise ??= import(pathToFileURL(bridgePath).href + '?plugin=' + Date.now())
    return bridgePromise
  }
  let usagePromise
  const loadUsage = () => {
    usagePromise ??= import(pathToFileURL(usageModule).href + '?plugin=' + Date.now())
    return usagePromise
  }

  let supervisorPromise
  const loadSupervisor = () => supervisorPromise ??= import(pathToFileURL(path.join(path.dirname(bridgePath), 'supervisor.mjs')).href + '?plugin=' + Date.now())
  const disposers = []
  const str = { type: 'string' }, num = { type: 'number' }, strings = { type: 'array', items: str }
  const postFields = { id:str, title:str, prompt:str, cwd:str, agent:{enum:['kimi','codex','copilot','opencode']},
    model:str, effort:str, runId:str, deps:strings, maxRetries:num, stallMs:num, timeoutMs:num, allowedPaths:strings,
    forbiddenActions:strings, planSteps:strings, gate:{type:'object',properties:{cmd:str,regex:str}},
    budget:{type:'object',properties:{maxTokens:num,maxCredits:num}} }
  for (const [name, description, fields, required, run] of [
    ['post','Post an idempotent supervised task.',postFields,['id','title','prompt','agent','cwd'],(m,a) => m.postTask(a)],
    ['status','Read daemon and task states.',{},[],m => m.supervisorStatus()],
    ['report','Read up to six new task summaries and the next cursor.',{since:num},[],(m,a) => m.taskReport(a)],
    ['ack','Acknowledge a report cursor or one task.',{cursor:num,taskId:str},[],(m,a) => m.ackTasks(a.taskId ?? a.cursor)],
    ['progress','Read latest actions and evidence.',{taskId:str},[],(m,a) => m.taskProgress(a.taskId)],
    ['pause','Pause dispatch; keep monitoring active workers.',{},[],m => m.pause()],
    ['resume','Resume dispatch.',{},[],m => m.resume()],
  ]) {
    disposers.push(ctx.tools.register(textTool('supervisor_' + name,
      description + ' Lead 每回合优先用 report 的增量，不要 tail 轮询。',
      {type:'object',properties:fields,required}, async (args, exec) => {
        const spec = name === 'post' ? { ...args, ...leadOrigin(exec) } : args ?? {}
        const reply = await run(await loadSupervisor(), spec)
        if (name === 'report') return ['cursor=' + reply.cursor + ' more=' + reply.more, ...reply.reports].join('\n')
        return JSON.stringify(reply)
      }, {concurrencySafe:['status','progress','report'].includes(name)})))
  }

  disposers.push(ctx.tools.register(textTool(
    'agent_models',
    'List the agents that can be delegated to and their models. Copilot models are discovered live over ACP from the local Copilot CLI, including the premium-request multiplier of each model. Use this before agent_run when a model must be chosen, and prefer low-multiplier models unless the task needs a stronger one.',
    { type: 'object', properties: { refresh: { type: 'boolean', description: 'Re-discover the Copilot catalog instead of using the one-hour cache.' } } },
    async (args) => {
      const bridge = await loadBridge()
      const catalog = await bridge.listModels({ refresh: args?.refresh === true })
      const lines = []
      for (const [agent, entry] of Object.entries(catalog)) {
        if (agent === 'copilotDiscoveryError') continue
        lines.push(`# ${agent}`)
        for (const model of entry.models ?? []) {
          const multiplier = model.multiplier === undefined ? '' : ` [${model.multiplier}x]`
          lines.push(`  ${model.id}${multiplier} — ${model.name ?? model.id}`)
        }
        if (entry.note) lines.push(`  note: ${entry.note}`)
        if (entry.discoveryError) lines.push(`  discovery error: ${entry.discoveryError}`)
      }
      return lines.join('\n')
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_run',
    'Delegate one self-contained task to another agent in its own isolated run. The child sees only `prompt`, so state goal, references, scope and expected result completely. Async is the default: the call returns a run id immediately and the result lands in the run record; wait with agent_wait. For supervised work use supervisor_post and read incremental supervisor_report summaries. Pass the delegating run id as parentId so the run tree keeps the delegation chain.',
    {
      type: 'object',
      required: ['agent', 'prompt'],
      properties: {
        agent: { type: 'string', enum: ['copilot', 'codex', 'kimi', 'opencode'] },
        prompt: { type: 'string', description: 'Complete, self-contained task brief for the child agent.' },
        model: { type: 'string', description: 'Model id from agent_models. Omit for the agent default.' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'], description: 'Reasoning effort, default medium.' },
        cwd: { type: 'string', description: 'Absolute working directory for the child.' },
        mode: { type: 'string', enum: ['agent', 'plan'], description: 'plan makes OpenCode read-only for audits.' },
        async: { type: 'boolean', description: 'Default true. Set false to block and return the completed record.' },
        parentId: { type: 'string', description: 'Run id of the delegating run, for the run tree.' },
        title: { type: 'string', description: 'Short human title for the run tree.' },
      },
    },
    async (args, exec) => {
      const bridge = await loadBridge()
      const { async = true, ...rest } = args ?? {}
      const started = await bridge.startRun({ ...rest, ...leadOrigin(exec), runMode: async ? 'async' : 'sync' })
      if (async) return json(started)
      return json({
        runId: started.runId,
        status: started.record?.status ?? 'completed',
        result: await readResult(bridge, started.runId),
        record: started.record,
      })
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_wait',
    'Wait for one delegated run to finish and return its terminal record plus the child result text. Prefer this over polling agent_status.',
    { type: 'object', required: ['runId'], properties: { runId: { type: 'string' }, timeoutMs: { type: 'number', description: 'Maximum wait, default 300000.' } } },
    async (args) => {
      const bridge = await loadBridge()
      const record = await bridge.waitRun(args.runId, { timeoutMs: args?.timeoutMs ?? 300000 })
      return json({ record, result: await readResult(bridge, args.runId) })
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_status',
    'Read one delegated run record (status, model, effort, usage, error, file paths).',
    { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } },
    async (args) => {
      const bridge = await loadBridge()
      return json(bridge.readRun(args.runId))
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_tree',
    'Aerial-style overview of all delegated runs: roots with nested children, live statuses, models and a credit summary. Check it before declaring work finished.',
    { type: 'object', properties: { includeFinishedHours: { type: 'number', description: 'Include runs finished within this many hours, default 24.' } } },
    async (args) => {
      const bridge = await loadBridge()
      return json(bridge.runTree({ includeFinishedHours: args?.includeFinishedHours ?? 24 }))
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_stop',
    'Stop one running delegated run.',
    { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } },
    async (args) => {
      const bridge = await loadBridge()
      return json(bridge.stopRun(args.runId))
    },
    { concurrencySafe: false },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_tail',
    'Inspect a delegated run without blocking: status, elapsed time, last lines of the child output and any available result. Use it at supervision checkpoints to decide whether a long task is on track, drifting, stuck, or already done.',
    {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        lines: { type: 'number', description: 'How many trailing non-empty output lines to return, default 40, max 200.' },
      },
    },
    async (args) => {
      const bridge = await loadBridge()
      const record = bridge.readRun(args?.runId)
      const maxLines = Math.max(1, Math.min(200, Number(args?.lines) || 40))
      const pidAlive = record.pid ? (() => {
        try { process.kill(Number(record.pid), 0); return true } catch { return false }
      })() : null
      let tail = '<output not available yet>'
      try {
        const text = fs.readFileSync(record.outputFile, 'utf8')
        const lines = text.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim().length > 0)
        tail = lines.slice(-maxLines).join('\n')
      } catch { /* keep placeholder */ }
      const started = record.startedAt ? Date.parse(record.startedAt) : NaN
      const ended = record.endedAt ? Date.parse(record.endedAt) : Date.now()
      const elapsed = Number.isFinite(started) ? ((ended - started) / 60000).toFixed(1) + ' min' : '?'
      let result = ''
      try { result = fs.readFileSync(record.resultFile, 'utf8').trim() } catch { /* no result yet */ }
      const stale = record.status === 'running' && pidAlive === false
      return [
        `run ${record.id} · ${record.agent}${record.model ? ' · ' + record.model : ''} · ${record.status} · ${elapsed} elapsed`
          + (record.outputBytes !== undefined ? ` · ${record.outputBytes} bytes streamed` : '')
          + (record.lastOutputAt ? ` · last output ${record.lastOutputAt}` : ''),
        `title: ${record.title ?? '-'} · cwd: ${record.cwd ?? '-'} · pid: ${record.pid ?? '-'}${pidAlive === true ? ' (alive)' : pidAlive === false ? ' (not alive)' : ''}`,
        stale ? 'STALE: run status is running but its worker pid is gone — stop it and re-dispatch (agent_stop / agent_steer will not revive it).' : '',
        result ? `result (${result.length} chars):\n${result.length > 4000 ? result.slice(0, 4000) + '\n…[truncated]' : result}` : '',
        `--- output tail (${maxLines} lines) ---`,
        tail,
      ].filter(Boolean).join('\n')
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_steer',
    'Course-correct a running delegated run: stop it and relaunch the same task with the original brief plus extra corrective instructions (observed deviation, missing constraints, new evidence). Returns the stopped record and the new run id. Prefer this over waiting silently when a supervision checkpoint shows drift or stalls.',
    {
      type: 'object',
      required: ['runId', 'extraInstructions'],
      properties: {
        runId: { type: 'string' },
        extraInstructions: { type: 'string', description: 'Corrective instructions appended to the original brief; state what changed and what to do instead.' },
        title: { type: 'string', description: 'Optional replacement title for the new run.' },
      },
    },
    async (args) => {
      const bridge = await loadBridge()
      const record = bridge.readRun(args?.runId)
      if (record.status !== 'running' && record.status !== 'queued') {
        return json({ error: 'run is not running; start a fresh agent_run instead', record })
      }
      let originalPrompt = ''
      try { originalPrompt = fs.readFileSync(record.promptFile, 'utf8') } catch { /* fall back to empty */ }
      const stopped = bridge.stopRun(args.runId)
      const prompt = [
        originalPrompt,
        '',
        '## 监督纠偏指令（Lead 中途追加，必须优先遵守）',
        String(args.extraInstructions ?? ''),
      ].join('\n')
      const started = await bridge.startRun({
        agent: record.agent,
        model: record.model ?? undefined,
        effort: record.effort ?? undefined,
        cwd: record.cwd ?? undefined,
        title: args?.title ?? record.title ?? undefined,
        wakeRequested: record.wakeRequested, originSessionId: record.originSessionId,
        parentId: record.parentId ?? undefined,
        prompt,
        runMode: 'async',
      })
      return json({ stopped, newRunId: started.runId, record: started.record })
    },
    { concurrencySafe: false },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_nudge',
    'Course-correct a running delegated run without losing its context: cancels the current turn and continues in the same persistent ACP session with corrective instructions (Kimi/Copilot/OpenCode). One-shot runs fall back to stop + relaunch. Use at supervision checkpoints when a long run drifts, misses constraints, or stalls.',
    {
      type: 'object',
      required: ['runId', 'instructions'],
      properties: {
        runId: { type: 'string' },
        instructions: { type: 'string', description: 'What is wrong and what to do instead; the worker keeps its session context.' },
      },
    },
    async (args) => {
      const bridge = await loadBridge()
      return json(await bridge.nudgeRun(args.runId, args.instructions))
    },
    { concurrencySafe: false },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_inbox',
    'Read and acknowledge the bridge notification queue: completed/failed/timed-out delegated runs recorded since the last acknowledgement. Check it at the start of every turn and after dispatching long runs; ack by runId (or "all") once the result is handled, so no delegated result is ever dropped.',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'ack'], description: 'Default list.' },
        unreadOnly: { type: 'boolean', description: 'List unread only, default true.' },
        limit: { type: 'number', description: 'Max items, default 30.' },
        runId: { type: 'string', description: 'Run id to acknowledge, or "all".' },
      },
    },
    async (args) => {
      const bridge = await loadBridge()
      if (args?.action === 'ack') return json(bridge.ackNotifications(args?.runId ?? 'all'))
      const items = bridge.listNotifications({ unreadOnly: args?.unreadOnly !== false, limit: args?.limit ?? 30 })
      return items.length ? json(items) : 'no unread notifications'
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_usage',
    'Read the remaining account quota or credits of every metered delegate channel: GitHub Copilot subscription credits (the same balance VSCode spends), Codex ChatGPT usage windows and credits, and Kimi Code login health. Read-only; call it before planning expensive delegations or when the user asks how much quota is left.',
    { type: 'object', properties: {} },
    async () => {
      const module = await loadUsage()
      const usage = await module.accountUsage()
      return [formatCopilot(usage.copilot), formatCodex(usage.codex), formatKimi(usage.kimi), `queried ${usage.generatedAt}`].join('\n')
    },
  )))

  return ctx.effect(() => {
    let progressCache, progressAt = 0
    const latestProgress = () => {
      if (!progressCache || Date.now() - progressAt >= 5000) {
        progressAt = Date.now()
        progressCache = loadSupervisor().then(m => m.peekSupervisor('progress')).catch(() => ({online:false}))
      }
      return progressCache
    }
    const usageCache = { at: 0, value: null }
    const usageSnapshot = async () => {
      if (usageCache.value && Date.now() - usageCache.at < 60_000) return usageCache.value
      try {
        const module = await loadUsage()
        usageCache.at = Date.now()
        usageCache.value = await module.accountUsage()
      } catch (error) {
        usageCache.at = Date.now()
        usageCache.value = { error: error?.message ?? String(error) }
      }
      return usageCache.value
    }
    const sendJson = (res, status, value) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      })
      res.end(JSON.stringify(value))
    }
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS' })
        res.end()
        return
      }
      try {
        if (url.pathname === '/health') return sendJson(res, 200, { ok: true })
        if (req.method !== 'GET') return sendJson(res, 405, { error:'GET required' })
        if (url.pathname === '/supervisor') return sendJson(res, 200, await (await loadSupervisor()).peekSupervisor('status'))
        if (url.pathname === '/progress') return sendJson(res, 200, await latestProgress())
        if (url.pathname === '/list') {
          const hours = Number(url.searchParams.get('hours') ?? 24)
          const list = buildList(Number.isFinite(hours) ? hours : 24)
          const state = await latestProgress()
          const progress = new Map(state.progress?.map(p => [p.runId,p.detail]))
          const summarize = (await loadSupervisor().catch(() => null))?.progressSummary
          for (const run of list.live) {
            if (run.lastLine) run.lastLine = summarize?.(run.lastLine) || ''
            run.progress = progress.get(run.id) || run.lastLine || 'Waiting for output'
          }
          return sendJson(res, 200, { ...list, supervisor:state.online ? (state.paused ? 'paused' : 'online') : 'offline' })
        }
        if (url.pathname === '/usage') return sendJson(res, 200, await usageSnapshot())
        return sendJson(res, 404, { error: 'not found' })
      } catch (error) {
        return sendJson(res, 500, { error: error?.message ?? String(error) })
      }
    })
    server.on('error', (error) => console.error('[agent-bridge] ' + (error?.message ?? error)))
    server.listen(port, '127.0.0.1')
    return () => {
      try { server.close() } catch { /* already closed */ }
      for (const dispose of disposers) { try { dispose() } catch { /* already released */ } }
    }
  })
}

async function readResult(bridge, runId) {
  try {
    const record = bridge.readRun(runId)
    const text = fs.readFileSync(record.resultFile, 'utf8')
    return text.length > 12000 ? text.slice(0, 12000) + '\n…[truncated]' : text
  } catch (error) {
    return `<result unavailable: ${error?.message ?? String(error)}>`
  }
}
