import readline from 'node:readline';
import { postSchema } from './task-spec.mjs';
import { call, postTask, taskReport, supervisorStatus } from './supervisor.mjs';
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
export const agentStatus = (...args) => call('runtime', ['agentStatus', ...args]);
export const listModels = (...args) => call('runtime', ['listModels', ...args]);
export const accountUsage = (...args) => call('runtime', ['accountUsage', ...args]);
export function startRun(spec) {
  const cwd = spec.cwd ?? (typeof spec.sessionKey === 'string' ? JSON.parse(spec.sessionKey)[1] : process.cwd());
  return call('runtime', ['startRun', { ...spec, cwd, parentId:process.env.DSH_BRIDGE_PARENT_RUN || spec.parentId }]);
}
export const waitRun = (...args) => call('runtime', ['waitRun', ...args]);
export const readRun = (...args) => call('runtime', ['readRun', ...args]);
export const runTree = (...args) => call('runtime', ['runTree', ...args]);
export const stopRun = id => typeof id === 'string' && id.startsWith('task:') ? call('stopTask',id.slice(5)) : call('runtime',['stopRun',id]);
export const listNotifications = (...args) => call('runtime', ['listNotifications', ...args]);
export const ackNotifications = (...args) => call('runtime', ['ackNotifications', ...args]);
export const nudgeRun = (...args) => call('runtime', ['nudgeRun', ...args]);
export const tailRun = (...args) => call('runtime', ['tailRun', ...args]);
export const steerRun = (...args) => call('runtime', ['steerRun', ...args]);
export const resultText = (...args) => call('runtime', ['resultText', ...args]);

// MCP server (stdio, newline-delimited JSON-RPC)
// ---------------------------------------------------------------------------

const MCP_TOOLS = [
  { name:'supervisor_post',description:'Execute an explicit single, chain, parallel or escalate task.',inputSchema:postSchema },
  { name:'supervisor_status',description:'Read supervisor tasks and child runs.',inputSchema:{type:'object',properties:{}} },
  { name:'supervisor_report',description:'Read task results by cursor.',inputSchema:{type:'object',properties:{since:{type:'integer',minimum:0}}} },
  {
    name: 'agent_models',
    description: 'Read provider availability, operator-supplied model metadata, user preferences, and recent run statistics.',
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean', description: 'Re-discover the Copilot model catalog instead of using the one-hour cache.' } } },
  },
  {
    name: 'agent_run',
    description: 'Delegate one self-contained task to a configured provider in its own isolated run. Async runs return a runId immediately; results are written to the run record.',
    inputSchema: {
      type: 'object',
      required: ['agent', 'prompt'],
      properties: {
        agent: { type: 'string', description: 'Provider id from agent_models.' },
        prompt: { type: 'string', description: 'Complete self-contained task brief. The child sees only this text.' },
        model: { type: 'string', description: 'Model id from agent_models. Omit for the agent default.' },
        effort: { type: 'string', enum: EFFORTS, description: 'Reasoning effort. Default medium.' },
        cwd: { type: 'string', description: 'Absolute working directory for the child.' },
        mode: { type: 'string', enum: ['agent', 'plan'], description: 'plan makes opencode read-only.' },
        async: { type: 'boolean', description: 'Default true. false blocks until the run finishes and returns its result.' },
        parentId: { type: 'string', description: 'Run id of the delegator, for the Aerial-style run tree.' },
        title: { type: 'string', description: 'Short human title for the run tree.' },
      },
    },
  },
  {
    name: 'agent_usage',
    description: 'Read remaining account quota/credits for every metered channel: Copilot subscription premium-interaction credits, Codex ChatGPT usage windows, and Kimi Code (best effort). Read-only.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'agent_status',
    description: 'Read one run record by id, including status, usage, error and file paths.',
    inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } },
  },
  {
    name: 'agent_wait',
    description: 'Wait for a run to finish (or reach the timeout) and return its terminal record.',
    inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' }, timeoutMs: { type: 'number' } } },
  },
  {
    name: 'agent_tree',
    description: 'Aerial-style view of all runs: roots with nested children, live statuses and a credit summary.',
    inputSchema: { type: 'object', properties: { includeFinishedHours: { type: 'number' } } },
  },
  {
    name: 'agent_stop',
    description: 'Stop a run by ID or an entire task using task:<id>.',
    inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } },
  },
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'supervisor_post': return postTask({...args,wakeRequested:false,originSessionId:null});
    case 'supervisor_status': return supervisorStatus();
    case 'supervisor_report': return taskReport(args);
    case 'agent_models':
      return listModels({ refresh: !!args.refresh });
    case 'agent_usage':
      return accountUsage();
    case 'agent_run': {
      const { async = true, ...rest } = args;
      const result = await startRun({ ...rest, wakeRequested: false, originSessionId: null, runMode: async ? 'async' : 'sync' });
      return result;
    }
    case 'agent_status':
      return readRun(args.runId);
    case 'agent_wait':
      return waitRun(args.runId, { timeoutMs: args.timeoutMs ?? 300000 });
    case 'agent_tree':
      return runTree({ includeFinishedHours: args.includeFinishedHours ?? 24 });
    case 'agent_stop':
      return stopRun(args.runId);
    default:
      throw new Error('unknown tool: ' + name);
  }
}

export function runMcpServer() {
  const rl = readline.createInterface({ input: process.stdin });
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let request;
    try { request = JSON.parse(line); } catch { return; }
    const { id, method, params } = request;
    try {
      let result;
      if (method === 'initialize') {
        result = {
          protocolVersion: params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'dsh-agent-bridge', version },
        };
      } else if (method === 'tools/list') {
        result = { tools: MCP_TOOLS };
      } else if (method === 'tools/call') {
        const value = await callTool(params?.name, params?.arguments || {});
        result = { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], isError: false };
      } else if (method === 'notifications/initialized' || method === 'ping') {
        if (method === 'ping') result = {};
        else return;
      } else {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } });
        return;
      }
      send({ jsonrpc: '2.0', id, result });
    } catch (e) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: e.message } });
    }
  });
}

export const version = '0.6.2';
