// Verification-only Cordis plugin. Load in a disposable DSH profile with the packed bridge.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
export const inject = ['agents','agentTeams','tools','sessions'];
export function apply(ctx) {
  const timer=setTimeout(() => {console.error('HOST070 timed out');process.exit(1);},60000);
  setTimeout(async () => {
    try {
      const home=process.env.DSH_AGENT_BRIDGE_HOME;
      assert.ok(home && fs.existsSync(path.join(home,'qa-only')),'isolated QA home required');
      const a=randomUUID(), b=randomUUID();
      const row={id:'task-1',revision:1,status:'pending',subject:'Seeded read-only fixture',
        description:'',blockedBy:[],writeScopes:[]};
      const create=(sessionId,seed) => ctx.agents.create({sessionId,seed,meta:{cwd:home},
        agentOptions:{provider:'deepseek-official',model:'deepseek-flash'}});
      const {agent:first}=await create(a,[{seq:0,type:'team/task',time:Date.now(),data:{version:2,teamId:a,task:row}}]);
      await ctx.agentTeams.setEnabled(first,true);
      const {agent:second}=await create(b);
      const tool=(agent,name,args={}) => ctx.tools.executable(name,agent).execute(args,{agent});
      assert.equal(ctx.agentTeams.listTasks(first)[0].subject,row.subject);
      let mirror;
      for (let i=0;i<80 && !mirror;i++) {
        const state=JSON.parse(await tool(second,'supervisor_status'));
        mirror=state.tasks.find(t => t.source==='team' && t.sessionId===a);
        if (!mirror) await delay(100);
      }
      assert.equal(mirror?.subject,row.subject);
      assert.equal(JSON.parse(await tool(second,'bridge_whoami')).sessionId,b);
      const id='host-'+randomUUID().slice(0,8);
      await tool(first,'supervisor_post',{id,agent:'fixture',cwd:home,title:id,prompt:'42',wakeTarget:'active'});
      let wake;
      for (let i=0;i<150&&!wake;i++) {
        const entries=fs.readFileSync(path.join(home,'state.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
        wake=entries.find(e=>e.type==='wake' && e.taskId===id)?.patch.wake;
        if (!wake) await delay(100);
      }
      assert.equal(wake?.state,'delivered'); assert.equal(wake.sessionId,b);
      const matches=s => s.snapshotEvents().filter(e => e.type==='user/message' &&
        e.data.source?.kind==='dsh-agent-bridge' && e.data.content.some(c => c.text?.includes(id)));
      await second.whenIdle();
      assert.equal(matches(first.session).length,0);
      assert.equal(matches(second.session).length,1);
      console.log('HOST070 PASS real roots',a,b,'Team list/mirror',mirror.id,'revision',mirror.revision,
        'active wake',id,'recipient',wake.sessionId,'messages 0/1');
      process.exit(0);
    } catch(e) {console.error('HOST070 FAIL',e.message);process.exit(1);}
    finally { clearTimeout(timer); }
  },900);
}
