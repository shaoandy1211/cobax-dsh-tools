import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths.mjs';

export function schedulingConfig() {
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(path.join(dataDir,'config.json'),'utf8').replace(/^\uFEFF/,''));
  } catch (e) {
    if (e.code !== 'ENOENT') throw Error('invalid or unreadable config.json');
  }
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const positive = (v,name) => {
    if (!Number.isSafeInteger(v) || v < 1 || v > 2147483647) throw Error('invalid scheduling setting '+name);
    return v;
  };
  if (!object(config) || (config.providerLimits !== undefined && !object(config.providerLimits)))
    throw Error('invalid scheduling configuration');
  const setting = (key,env,fallback) => positive(process.env[env] === undefined ? config[key] ?? fallback : Number(process.env[env]),key);
  return {
    staleScanMs:setting('staleScanMs','DSH_AGENT_BRIDGE_STALE_SCAN_MS',45000),
    maxTasks:setting('maxTasks','DSH_AGENT_BRIDGE_MAX_TASKS',4),
    maxProviderRuns:setting('maxProviderRuns','DSH_AGENT_BRIDGE_MAX_PROVIDER_RUNS',2),
    queueTimeoutMs:setting('queueTimeoutMs','DSH_AGENT_BRIDGE_QUEUE_TIMEOUT_MS',300000),
    providerLimits:Object.fromEntries(Object.entries(config.providerLimits ?? {}).map(([k,v]) => [k,positive(v,k)])),
  };
}
