// Optional Host adapter. listTasks takes the live root Agent, not its session ID.
export function startTeamSync(ctx,send) {
  const fields = ({id,subject,status,ownerId,blockedBy,revision}) => ({id,subject,status,ownerId,blockedBy,revision});
  const known = new Set(), pending = new Map();
  let disposed = false;
  function enqueue(id,work) {
    const next = (pending.get(id) || Promise.resolve()).then(() => disposed || work()).catch(() => {
      known.delete(id);
      console.warn('[agent-bridge] Team mirror unavailable or unsupported fields');
    });
    pending.set(id,next);
    next.then(() => { if (pending.get(id) === next) pending.delete(id); });
    return next;
  }
  async function snapshot(session, agent = ctx.agents.get(session.id)) {
    if (!agent) return;
    const seq = session.seq - 1;
    if (ctx.agentTeams.isEnabled?.(agent) === false) {
      await send({sessionId:session.id,seq,enabled:false,rows:[]});
      known.add(session.id);
      return;
    }
    const rows = await ctx.agentTeams.listTasks(agent);
    await send({sessionId:session.id,seq,full:true,enabled:true,rows:rows.map(fields)});
    known.add(session.id);
  }
  ctx.on('session/event',(session,event) => {
    if (session.header.origin === 'subagent') return;
    if (event.type !== 'team/task' && event.type !== 'team/mode') return;
    return enqueue(session.id,async () => {
      if (!known.has(session.id) || event.type === 'team/mode') await snapshot(session);
      if (event.type === 'team/task') {
        if (event.data?.version !== 2 || event.data.teamId !== session.id) throw Error('unsupported Team event');
        await send({sessionId:session.id,seq:event.seq,full:false,rows:[fields(event.data.task)]});
      }
    });
  });
  ctx.on('agent/created',({agent}) => {
    const s = agent.session;
    if (s.header.origin !== 'subagent') enqueue(s.id,() => known.has(s.id) || snapshot(s,agent));
  });
  ctx.on('session/disposed',session => known.delete(session.id));
  for (const {session} of ctx.agents.list()) if (session.header.origin !== 'subagent')
    enqueue(session.id,() => snapshot(session));
  return () => { disposed = true; };
}
