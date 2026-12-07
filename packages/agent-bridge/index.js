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
import { startTeamSync } from './bridge/team-host.mjs'
import { startWakeHost } from './bridge/wake-host.mjs'
import { leadOrigin, wakeTargetSchema } from './bridge/wake.mjs'
import http from 'node:http'
import { postSchema } from './bridge/task-spec.mjs'
import { POLICY } from './bridge/delegation-policy.mjs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const inject = ['tools', 'systemPrompt']

const DEFAULT_BRIDGE = fileURLToPath(new URL('./bridge/bridge.mjs', import.meta.url))
const DEFAULT_USAGE = fileURLToPath(new URL('./bridge/usage.mjs', import.meta.url))
function json(value) {
  return JSON.stringify(value, null, 2)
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
  ctx.inject?.(['agentTeams','agents'],teamCtx => {
    teamCtx.effect(() => startTeamSync(teamCtx,async update => (await loadSupervisor()).call('teamSync',update)),
      'agent-bridge: read-only Team mirror')
  })
  const disposers = []
  const str = { type: 'string' }, num = { type: 'number' }
  disposers.push(ctx.tools.register(textTool('bridge_whoami','Show the current session, its originating tasks and supervisor status.',
    {type:'object',properties:{}},async (_,exec) => json(await (await loadSupervisor()).call('whoami',null,exec?.agent?.session?.id)))))
  for (const [name, description, fields, required, run] of [
    ['post','Post an idempotent single, chain, parallel or escalate task using explicit targets, with up to two composite levels and eight leaf runs.',postSchema.properties,postSchema.required,(m,a) => m.postTask(a)],
    ['claim','Take ownership of a bridge task or run in the current session.',{taskId:str,runId:str},[],(m,a,id) => m.call('claim',a,id)],
    ['status','Read daemon and task states.',{},[],m => m.supervisorStatus()],
    ['report','Read up to six new task summaries and the next cursor.',{since:num,controlSince:num,scope:{enum:['all','session']},sessionId:str},[],(m,a,id) => m.taskReport({...a,sessionId:a.sessionId || id})],
    ['ack','Acknowledge a report cursor or one task.',{cursor:num,taskId:str},[],(m,a,id) => m.ackTasks(a.taskId ?? a.cursor,id)],
    ['progress','Read latest actions and evidence.',{taskId:str},[],(m,a) => m.taskProgress(a.taskId)],
    ['pause','Pause dispatch; keep monitoring active workers.',{taskId:str},[],(m,a,id) => m.pause(id,a.taskId)],
    ['resume','Resume dispatch.',{taskId:str},[],(m,a,id) => m.resume(id,a.taskId)],
  ]) {
    disposers.push(ctx.tools.register(textTool('supervisor_' + name,
      description + ' Lead 每回合优先用 report 的增量，不要 tail 轮询。',
      {type:'object',properties:fields,required}, async (args, exec) => {
        const spec = name === 'post' ? { ...args, ...leadOrigin(exec,args?.originSessionId) } : args ?? {}
        const reply = await run(await loadSupervisor(), spec,exec?.agent?.session?.id)
        if (name === 'report') return ['cursor='+reply.cursor+' more='+reply.more+
          ' controlCursor='+reply.controlCursor+' moreActions='+reply.moreActions,
          ...reply.entries.map(r => [r.report,'source='+r.source,'originSessionId='+r.originSessionId,'ownerSessionId='+r.ownerSessionId].join(' · ')),
          ...reply.actions.map(a => JSON.stringify(a))].join('\n')
        return JSON.stringify(reply)
      }, {concurrencySafe:['status','progress','report'].includes(name)})))
  }

  disposers.push(ctx.tools.register(textTool(
    'agent_models',
    'List configured providers, models, capabilities, modelMeta, preferences, availability and recent run statistics for the Leader.',
    { type: 'object', properties: { refresh: { type: 'boolean', description: 'Re-discover the Copilot catalog instead of using the one-hour cache.' } } },
    async (args) => {
      const bridge = await loadBridge()
      const catalog = await bridge.listModels({ refresh: args?.refresh === true })
      return json(catalog)
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_run',
    'Delegate one self-contained task to another agent in its own isolated run. The child sees only `prompt`, so state goal, references, scope and expected result completely. Async is the default: the call returns a run id immediately and the result lands in the run record; wait with agent_wait. For supervised work use supervisor_post and read incremental supervisor_report summaries. Pass the delegating run id as parentId so the run tree keeps the delegation chain.',
    {
      type: 'object',
      required: ['agent', 'prompt'],
      properties: {
        agent: { type: 'string', description: 'Provider id from agent_models.' },
        prompt: { type: 'string', description: 'Complete, self-contained task brief for the child agent.' },
        model: { type: 'string', description: 'Model id from agent_models. Omit for the agent default.' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'], description: 'Reasoning effort, default medium.' },
        cwd: { type: 'string', description: 'Absolute working directory for the child.' },
        mode: { type: 'string', enum: ['agent', 'plan'], description: 'plan makes OpenCode read-only for audits.' },
        async: { type: 'boolean', description: 'Default true. Set false to block and return the completed record.' },
        wakeTarget:wakeTargetSchema,
        parentId: { type: 'string', description: 'Run id of the delegating run, for the run tree.' },
        title: { type: 'string', description: 'Short human title for the run tree.' },
      },
    },
    async (args, exec) => {
      const bridge = await loadBridge()
      const { async = true, ...rest } = args ?? {}
      const started = await bridge.startRun({ ...rest, ...leadOrigin(exec,args?.originSessionId), runMode: async ? 'async' : 'sync' })
      if (async) return json(started)
      return json({
        runId: started.runId,
        status: started.record?.status ?? 'completed',
        result: await bridge.resultText(started.runId),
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
      return json({ record, result: await bridge.resultText(args.runId) })
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_status',
    'Read one delegated run record (status, model, effort, usage, error, file paths).',
    { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } },
    async (args) => {
      const bridge = await loadBridge()
      return json(await bridge.readRun(args.runId))
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_tree',
    'Aerial-style overview of all delegated runs: roots with nested children, live statuses, models and a credit summary. Check it before declaring work finished.',
    { type: 'object', properties: { includeFinishedHours: { type: 'number', description: 'Include runs finished within this many hours, default 24.' } } },
    async (args) => {
      const bridge = await loadBridge()
      return json(await bridge.runTree({ includeFinishedHours: args?.includeFinishedHours ?? 24 }))
    },
  )))

  disposers.push(ctx.tools.register(textTool(
    'agent_stop',
    'Stop a delegated run by ID or the entire task using task:<id>.',
    { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } },
    async (args, exec) => {
      const bridge = await loadBridge()
      return json(await bridge.stopRun(args.runId,exec?.agent?.session?.id))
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
      return bridge.tailRun(args)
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
    async (args, exec) => {
      const bridge = await loadBridge()
      return json(await bridge.steerRun(args,exec?.agent?.session?.id))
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
    async (args, exec) => {
      const bridge = await loadBridge()
      return json(await bridge.nudgeRun(args.runId, args.instructions,{},exec?.agent?.session?.id))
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
    async (args, exec) => {
      const bridge = await loadBridge()
      if (args?.action === 'ack') return json(await bridge.ackNotifications(args?.runId ?? 'all',exec?.agent?.session?.id))
      const items = await bridge.listNotifications({ unreadOnly: args?.unreadOnly !== false, limit: args?.limit ?? 30 })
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
    const latestProgress = async id => (await loadSupervisor()).taskProgress(id)
    // An explicit stop removes discovery. A hard kill leaves it for the Host to recover.
    const watchdog = setInterval(() => loadSupervisor().then(m => m.reviveDaemon()).catch(() => {}), 1500)
    loadSupervisor().then(m => m.ensureSupervisor()).catch(e => console.warn('[agent-bridge] daemon:', e.message))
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
        if (url.pathname === '/progress') return sendJson(res, 200, await latestProgress(url.searchParams.get('taskId')))
        if (url.pathname === '/list' || url.pathname === '/state') {
          const hours = Number(url.searchParams.get('hours') ?? 24)
          return sendJson(res, 200, await (await loadSupervisor()).call('state', Number.isFinite(hours) ? hours : 24))
        }
        if (url.pathname === '/providers') {
          const status = await (await loadBridge()).agentStatus()
          const providers = Object.entries(status).filter(([,v]) => typeof v?.ok === 'boolean')
            .map(([id,v]) => ({id, available:v.ok}))
          return sendJson(res, 200, { providers, configError:status.configError })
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
      clearInterval(watchdog)
      try { server.close() } catch { /* already closed */ }
      for (const dispose of disposers) { try { dispose() } catch { /* already released */ } }
    }
  })
}
