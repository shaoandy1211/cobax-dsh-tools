import { wakeTargetSchema } from './wake.mjs';
import { resolveProvider } from './providers.mjs';

export const modes = ['single','chain','parallel','escalate'];
export const leafLimit = 8;
const str = {type:'string'}, num = {type:'number'}, strings = {type:'array',items:str};
const gate = {type:'object',properties:{cmd:str,regex:str},additionalProperties:false};
const controls = {role:str,prompt:str,timeoutMs:{type:'integer',minimum:1},maxRetries:{type:'integer',minimum:0},gate};
const leaf = {type:'object',properties:{...controls,agent:str,model:str,mode:{const:'single'}},required:['agent'],additionalProperties:false};
function children(chain, nested) {
  const choices = nested ? [leaf,...modes.slice(1).map(mode => {
    const key = mode === 'chain' ? 'steps' : 'targets';
    return {type:'object',required:['mode',key],additionalProperties:false,
      properties:{...controls,mode:{const:mode},[key]:children(mode === 'chain',false)}};
  })] : [leaf];
  return {type:'array',minItems:1,items:{oneOf:choices.map(schema => chain ? {...schema,required:[...schema.required,'role']} : schema)}};
}
export const postSchema = {type:'object',required:['id','title','prompt','cwd'],properties:{
  wakeTarget:wakeTargetSchema,id:str,title:str,prompt:str,cwd:str,agent:str,model:str,effort:str,parentId:str,runId:str,
  mode:{type:'string',enum:modes,default:'single'},steps:children(true,true),targets:children(false,true),
  deps:strings,maxRetries:num,stallMs:num,timeoutMs:num,allowedPaths:strings,forbiddenActions:strings,planSteps:strings,
  gate,budget:{type:'object',properties:{maxTokens:num,maxCredits:num}},
}};

export function validateGate(g) {
  if (g === undefined) return;
  if (!g || Object.keys(g).length !== 1 || !(typeof g.cmd === 'string' && g.cmd.trim() || typeof g.regex === 'string'))
    throw Error('expected one gate cmd or regex');
  if ('regex' in g) new RegExp(g.regex);
}

export function validateMode(spec) {
  let leaves = 0, widthError;
  function visit(s,depth,needsRole) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw Error('invalid task node');
    const mode = s.mode === undefined ? 'single' : s.mode;
    if (!modes.includes(mode)) throw Error('invalid task mode');
    const key = mode === 'chain' ? 'steps' : 'targets';
    if (depth) {
      const keys = [...Object.keys(controls),'mode',...(mode === 'single' ? ['agent','model'] : [key])];
      if (Object.keys(s).some(k => !keys.includes(k)) || needsRole && !s.role) throw Error('invalid node fields or missing role');
      for (const k of ['role','prompt','agent','model']) if (s[k] !== undefined && !(typeof s[k] === 'string' && s[k].trim())) throw Error('invalid node ' + k);
      for (const [k,min] of [['maxRetries',0],['timeoutMs',1]]) if (s[k] !== undefined && (!Number.isSafeInteger(s[k]) || s[k] < min)) throw Error('invalid node ' + k);
    }
    validateGate(s.gate);
    if (mode === 'single') {
      if (s.steps !== undefined || s.targets !== undefined) throw Error('single expects agent');
      resolveProvider(s.agent);
      leaves++;
      return;
    }
    if (depth >= 2) throw Error('maximum composite depth is 2');
    if ([s.agent,s.model,s.runId,mode === 'chain' ? s.targets : s.steps].some(v => v !== undefined)) throw Error(mode + ' expects ' + key);
    const limit = mode === 'chain' ? 5 : 4;
    if (!Array.isArray(s[key]) || !s[key].length) throw Error(key + ' requires 1 to ' + limit + ' entries');
    if (s[key].length > limit) widthError = key + ' requires 1 to ' + limit + ' entries';
    for (const item of s[key]) visit(item,depth+1,mode === 'chain');
  }
  visit(spec,0,false);
  if (leaves <= leafLimit && widthError) throw Error(widthError);
  return leaves;
}
