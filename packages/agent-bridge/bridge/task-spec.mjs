import { resolveProvider } from './providers.mjs';

export const modes = ['single','chain','parallel','escalate'];
const str = {type:'string'}, num = {type:'number'}, strings = {type:'array',items:str};
const target = {type:'object',properties:{agent:str,model:str},required:['agent'],additionalProperties:false};
export const postSchema = {type:'object',required:['id','title','prompt','cwd'],properties:{
  id:str,title:str,prompt:str,cwd:str,agent:str,model:str,effort:str,parentId:str,runId:str,
  mode:{type:'string',enum:modes,default:'single'},
  steps:{type:'array',minItems:1,maxItems:5,items:{...target,required:['role','agent'],properties:{...target.properties,role:str,prompt:str}}},
  targets:{type:'array',minItems:1,maxItems:4,items:target},deps:strings,maxRetries:num,stallMs:num,timeoutMs:num,
  allowedPaths:strings,forbiddenActions:strings,planSteps:strings,gate:{type:'object',properties:{cmd:str,regex:str}},
  budget:{type:'object',properties:{maxTokens:num,maxCredits:num}},
}};

export function validateMode(s) {
  const mode = s.mode === undefined ? 'single' : s.mode;
  if (!modes.includes(mode)) throw Error('invalid task mode');
  if (mode === 'single') {
    if (s.steps !== undefined || s.targets !== undefined) throw Error('single expects agent');
    resolveProvider(s.agent);
    return;
  }
  const chain = mode === 'chain', key = chain ? 'steps' : 'targets';
  if ([s.agent,s.model,s.runId,chain ? s.targets : s.steps].some(v => v !== undefined)) throw Error(mode + ' expects ' + key);
  const items = s[key], limit = chain ? 5 : 4;
  if (!Array.isArray(items) || !items.length || items.length > limit) throw Error(key + ' requires 1 to ' + limit + ' entries');
  const keys = chain ? ['role','agent','model','prompt'] : ['agent','model'];
  for (const item of items) {
    if (!item || typeof item.agent !== 'string' || chain && !item.role ||
        Object.entries(item).some(([k,v]) => !keys.includes(k) || typeof v !== 'string' || !v.trim())) throw Error('invalid ' + key + ' entry');
    resolveProvider(item.agent);
  }
}
