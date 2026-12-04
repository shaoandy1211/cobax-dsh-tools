import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const dataDir = path.resolve(process.env.DSH_AGENT_BRIDGE_HOME || process.env.AGENT_BRIDGE_DATA_DIR || path.join(os.homedir(), '.dsh-agent-bridge'));

export function sessionKey({ agent, cwd = process.cwd(), model = null }) {
  if (!['kimi', 'copilot', 'opencode'].includes(agent)) throw new Error('unsupported ACP agent: ' + agent);
  const dir = fs.realpathSync.native(path.resolve(cwd));
  return JSON.stringify([agent, process.platform === 'win32' ? dir.toLowerCase() : dir, model || null]);
}
