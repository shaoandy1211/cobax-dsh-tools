import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths.mjs';

const builtins = ['codex', 'kimi', 'copilot', 'opencode'];
const variable = /^[A-Za-z_][A-Za-z0-9_]*$/;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = v => Array.isArray(v) && v.every(s => typeof s === 'string');
const efforts = ['low', 'medium', 'high', 'xhigh'];

function executable(command) {
  const win = process.platform === 'win32';
  const dirs = path.isAbsolute(command) ? [''] : (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extensions = win && !path.extname(command) ? ['.exe', '.com', '.cmd'] : [''];
  for (const dir of dirs) for (const ext of extensions) {
    const file = path.resolve(dir, command + ext);
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      if (win && /\.cmd$/i.test(file)) {
        // Launch the Node entry point of an npm shim directly. Task text never reaches cmd.exe.
        const entry = /"%(?:dp0%|~dp0)[\\/]?([^"\r\n]+\.(?:js|mjs|cjs))"\s+%\*/i.exec(fs.readFileSync(file, 'utf8'));
        if (entry) {
          const script = path.resolve(path.dirname(file), entry[1]);
          if (fs.statSync(script).isFile()) return { command:process.execPath, prefix:[script] };
        }
        continue;
      }
      if (!win || /\.(exe|com)$/i.test(file)) return { command:file, prefix:[] };
    } catch { /* try next PATH entry */ }
  }
  return null;
}

function configured(p, map) {
  if (!object(p) || typeof p.id !== 'string' || !/^[a-z][a-z0-9_-]{0,79}$/.test(p.id)
      || p.id === 'preferences' || map.has(p.id) || p.id in Object.prototype) throw Error('invalid or duplicate provider id');
  const fail = field => { throw Error('invalid ' + field + ' for ' + p.id); };
  const http = p.type === 'generic-http';
  const native = p.type === 'dsh-native';
  if (native && [p.profile,p.model].some(v => v !== undefined && (typeof v !== 'string' || !v.trim()))) fail('profile/model');
  if (!http && !native && p.type !== 'generic-cli') fail('type');
  const models = p.models ?? (native && p.model ? [p.model] : []);
  if (!strings(models) || models.some(m => !m.trim())) fail('models');
  if (p.defaults !== undefined && (!object(p.defaults) ||
      (p.defaults.effort !== undefined && !efforts.includes(p.defaults.effort)))) fail('defaults');
  const capabilities = { streaming:native || http || p.output === 'jsonl', resumable:false, steerable:false,
    cancelable:true, usage:native || http || p.output === 'jsonl', authType:p.apiKeyEnv ? 'apikey' : 'unknown' };
  if (p.capabilities !== undefined && !object(p.capabilities)) fail('capabilities');
  for (const [k,v] of Object.entries(p.capabilities || {})) {
    if (!Object.hasOwn(capabilities,k) || typeof v !== typeof capabilities[k] ||
        (['resumable','steerable'].includes(k) && v)) fail('capabilities');
    capabilities[k] = v;
  }
  const missing = [];
  let invocation;
  if (p.apiKeyEnv !== undefined && (typeof p.apiKeyEnv !== 'string' || !variable.test(p.apiKeyEnv))) fail('apiKeyEnv');
  if (p.env !== undefined && !object(p.env)) fail('env');
  for (const [name,template] of Object.entries(p.env || {})) {
    if (!variable.test(name) || typeof template !== 'string') fail('env');
    if ((name === p.apiKeyEnv || credentialName(name)) && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(template)) fail('credential env reference');
    for (const [,source] of template.matchAll(envReference)) if (!process.env[source]) missing.push(source);
  }
  if (p.apiKeyEnv && !Object.hasOwn(p.env || {},p.apiKeyEnv) && !process.env[p.apiKeyEnv]) missing.push(p.apiKeyEnv);
  if (http) {
    let url;
    try { url = new URL(p.baseUrl); } catch { fail('baseUrl'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail('baseUrl');
    if (p.protocol !== 'openai-chat') fail('protocol');
  } else {
    if (native && p.command === undefined) p = {...p,command:'dsh'};
    if (typeof p.command !== 'string' || !p.command.trim() ||
        (!path.isAbsolute(p.command) && /[\\/]/.test(p.command))) fail('command');
    if (!strings(p.args ?? []) || !['text','jsonl'].includes(p.output ?? 'text')) fail('args/output');
    invocation = executable(p.command);
    if (!invocation) missing.push('command');
  }
  return { ...p, models, invocation, capabilities, available:!missing.length,
    reason:missing.length ? 'missing: ' + [...new Set(missing)].join(', ') : null };
}

function checkMeta(meta) {
  if (meta === undefined) return;
  if (!object(meta) || !Object.values(meta).every(object)) throw Error('invalid modelMeta');
  for (const value of Object.values(meta)) {
    for (const k of ['contextK','costInPerM','costOutPerM']) {
      if (k in value && !(Number.isFinite(value[k]) && value[k] >= 0)) throw Error('invalid modelMeta.' + k);
    }
    if ('strengths' in value && !strings(value.strengths) || 'tools' in value && typeof value.tools !== 'boolean'
        || 'tier' in value && typeof value.tier !== 'string') throw Error('invalid modelMeta field');
  }
}

export function preferences() {
  try {
    const preferences = JSON.parse(fs.readFileSync(path.join(dataDir,'preferences.json'),'utf8').replace(/^\uFEFF/,''));
    if (!object(preferences)) throw Error();
    return { preferences };
  } catch (e) {
    return e.code === 'ENOENT' ? { preferences:null } : { preferences:null, preferencesError:'invalid or unreadable preferences.json' };
  }
}

export function registry() {
  const entries = new Map(builtins.map(id => [id, { id, type:'builtin', capabilities:{
    streaming:true, resumable:id !== 'codex', steerable:id !== 'codex', cancelable:true,
    usage:['copilot','kimi','opencode'].includes(id), authType:'cli' } }]));
  let config;
  try { config = fs.readFileSync(path.join(dataDir,'providers.json'),'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return { entries }; return { entries, error:'cannot read providers.json' }; }
  try {
    let doc;
    try { doc = JSON.parse(config.replace(/^\uFEFF/,'')); } catch { throw Error('invalid JSON'); }
    if (!Array.isArray(doc?.providers)) throw Error('expected providers array');
    const all = new Map(entries);
    for (const item of doc.providers) {
      checkMeta(item?.modelMeta);
      if (builtins.includes(item?.id) && item.modelMeta && !all.get(item.id).modelMeta &&
          Object.keys(item).every(k => ['id','modelMeta'].includes(k))) {
        all.set(item.id,{...all.get(item.id),modelMeta:item.modelMeta});
        continue;
      }
      const p = configured(item,all);
      all.set(p.id,p);
    }
    return { entries:all };
  } catch (e) { return { entries, error:'providers.json: ' + e.message }; }
}

export function resolveProvider(id) {
  const { entries, error } = registry();
  const provider = entries.get(id);
  if (!provider) throw Error(error || 'unknown provider: ' + id);
  return provider;
}

const envReference = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const credentialName = name => /(?:api[_-]?key|token|password|secret)$/i.test(name);

// Resolve in the transport only. The registry keeps the original references.
export function transportEnv(p) {
  return Object.fromEntries(Object.entries(p.env || {}).map(([name,template]) =>
    [name,template.replace(envReference, (_,source) => process.env[source] || '')]));
}

// Hold back a possible partial credential when the transport splits a chunk.
export function protectOutput(p, write) {
  const refs = new Set();
  if (p.apiKeyEnv && !Object.hasOwn(p.env || {},p.apiKeyEnv)) refs.add(p.apiKeyEnv);
  for (const [name,template] of Object.entries(p.env || {})) {
    for (const [,source] of template.matchAll(envReference)) {
      if (name === p.apiKeyEnv || credentialName(name) || credentialName(source)) refs.add(source);
    }
  }
  const values = [...refs].map(ref => process.env[ref]).filter(Boolean).sort((a,b) => b.length-a.length);
  const mask = text => values.reduce((out,value) => out.replaceAll(value,'<REDACTED>'),text);
  let pending = '';
  function feed(chunk, final = false) {
    const data = pending + chunk;
    let safe = '', i = 0;
    while (i < data.length && values.length) {
      const start = data[i];
      const candidates = values.filter(value => value[0] === start);
      if (!final && candidates.some(value => value.length > data.length-i && value.startsWith(data.slice(i)))) break;
      const match = candidates.find(value => data.startsWith(value,i));
      if (match) { safe += '<REDACTED>'; i += match.length; }
      else safe += data[i++];
    }
    pending = values.length ? data.slice(i) : '';
    if (safe || !values.length && data) write(values.length ? safe : data);
  }
  return {feed,mask,flush:() => feed('',true)};
}

export function cliInvocation(p, spec) {
  const args = (p.args ?? []).map(a => a.replace(/\{(prompt|model|effort|cwd)\}/g, (_, k) => spec[k] ?? ''));
  return { command:p.invocation.command, args:[...p.invocation.prefix, ...args], env:transportEnv(p) };
}

export function recentStats(rows) {
  const last = rows.filter(r => r.endedAt).sort((a,b) => Date.parse(b.endedAt) - Date.parse(a.endedAt)).slice(0,20);
  const mean = values => values.length ? values.reduce((a,b) => a+b,0) / values.length : null;
  const costs = last.map(r => r.usage?.aiCredits).filter(Number.isFinite);
  return { count:last.length, successRate:mean(last.map(r => Number(r.status === 'completed'))),
    averageDurationMs:mean(last.map(r => Date.parse(r.endedAt)-Date.parse(r.startedAt)).filter(Number.isFinite)),
    averageCostCredits:mean(costs), costSamples:costs.length };
}
