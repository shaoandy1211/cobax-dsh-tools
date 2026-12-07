window.__ModuleLoader__.load({
  id: '@cobax/dsh-agent-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    const API = 'http://127.0.0.1:39520';
    const POLL_MS = 2500;
    const ZH = typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '');
    const T = (en, zh) => (ZH ? zh : en);

    const muted = 'rgba(148,163,184,0.92)';
    const border = '1px solid rgba(127,127,127,0.28)';
    const COLORS = {
      running: '#22c55e', queued: '#a3a3a3', completed: '#38bdf8',
      failed: '#f87171', timeout: '#f59e0b', stopped: '#94a3b8',
    };
    const money = (value) => (value === undefined || value === null ? '?' : String(Math.round(value * 100) / 100));

    function duration(ms) {
      const seconds = Math.max(0, Math.round(ms / 1000));
      if (seconds < 60) return seconds + 's';
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return minutes + 'm' + String(seconds % 60).padStart(2, '0') + 's';
      return Math.floor(minutes / 60) + 'h' + String(minutes % 60).padStart(2, '0') + 'm';
    }

    function elapsedFrom(start, now) { return start ? duration(now-start) : ''; }

    function elapsed(run, now) {
      const start = Date.parse(run.startedAt || '');
      if (!Number.isFinite(start)) return '';
      const live = run.status === 'running' || run.status === 'queued';
      const end = live ? now : Date.parse(run.endedAt || '') || now;
      return elapsedFrom(start, end);
    }

    async function getJson(path) {
      const response = await fetch(API + path, { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    }

    function QuotaChips({ usage }) {
      if (!usage || usage.error) return null;
      const copilot = usage.copilot?.available ? usage.copilot.quota : null;
      const codex = usage.codex?.available ? usage.codex : null;
      const kimi = usage.kimi;
      const chip = (key, text, tone) => h('span', {
        key,
        style: {
          fontSize: 10, lineHeight: '15px', padding: '0 6px', borderRadius: 99,
          border: '1px solid rgba(127,127,127,0.35)', color: tone || 'inherit', whiteSpace: 'nowrap',
        },
      }, text);
      return h('span', { style: { display: 'inline-flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' } },
        chip('copilot', 'Copilot ' + (copilot
          ? money(copilot.remaining) + '/' + money(copilot.entitlement) + ' (' + money(copilot.percentRemaining) + '%)'
          : 'n/a'), copilot && (copilot.percentRemaining ?? 100) < 15 ? '#f87171' : undefined),
        chip('codex', 'Codex ' + (codex?.primary
          ? Math.max(0, 100 - codex.primary.usedPercent) + '% ' + T('left', '剩余')
          : 'n/a'), codex?.primary && 100 - codex.primary.usedPercent < 15 ? '#f59e0b' : undefined),
        chip('kimi', 'Kimi ' + (kimi?.available ? '✓' : T('需登录', '需登录')), kimi?.available ? undefined : '#f59e0b'),
      );
    }

    function AgentLine({ color, agent, effort, title, time, dim, progress }) {
      return h('div', {
        style: { display: 'flex', alignItems: 'center', gap: 7, padding: '1px 0', fontSize: 11, opacity: dim ? 0.66 : 1 },
      },
        h('span', {
          style: {
            width: 7, height: 7, borderRadius: 99, flex: '0 0 auto', background: color,
            boxShadow: color === COLORS.running ? '0 0 6px ' + color : 'none',
          },
        }),
        h('span', { style: { flex: '0 0 auto', font: '600 11px ui-monospace, monospace' } }, agent),
        effort ? h('span', { style: { flex: '0 0 auto', fontSize: 10, color: muted } }, effort) : null,
        h('span', {
          style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: muted },
        }, title || '', progress ? h('span', { style:{display:'block',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'} }, Array.from(progress.replace(/\s+/g,' ')).slice(0,80).join('')) : null),
        h('span', { style: { flex: '0 0 auto', font: '10.5px ui-monospace, monospace', color: muted, minWidth: 30, textAlign: 'right' } }, time || ''),
      );
    }

    const statusIcon = {pending:'○',queued:'◷',running:'●',review:'◐',completed:'✓',failed:'✕',
      blocked:'⊘',skipped:'–',stopped:'■',timeout:'◷'};

    function TaskLine({ task, now, concurrent }) {
      const [expanded,setExpanded] = useState(false);
      const rows = [];
      function collect(node,depth) {
        rows.push({node,depth});
        node.children?.forEach(child => collect(child,depth+1));
      }
      const root = Array.isArray(task.tree) ? task.tree[0] : task.tree;
      const children = task.mode === 'single' ? task.children : root?.children || task.children;
      children.forEach(child => collect(child,0));
      const progress = task.progress || {completed:task.settled,total:task.total};
      const ms = task.elapsedMs ?? ((Date.parse(task.endedAt) || now) - Date.parse(task.startedAt));
      const current = rows.filter(({node}) => !node.children?.length && ['queued','running','review'].includes(node.status));
      return h('details', {'data-task-id':task.id,open:concurrent,style:{padding:'3px 0',borderBottom:border}},
        h('summary', {style:{cursor:'pointer'}},
          h('span', {style:{border,borderRadius:8,padding:'0 5px'}},task.mode),
          ' ',task.title,' [',task.id,'] · ',task.originSessionId || '—',' · ',progress.completed+'/'+progress.total,' · ',task.status,
          ' · ',h('time',{'data-ms':ms},duration(ms)),
          !concurrent && current.length ? ' · '+current.map(({node}) => [node.nodeId,node.role || node.agent,node.status].filter(Boolean).join(' ')).join(', ') : ''),
        (expanded ? rows : rows.slice(0,8)).map(({node:n,depth}) => {
          const summary = n.summary || n.progress || '';
          return h('div',{key:n.nodeId || n.step,'data-node-id':n.nodeId || n.step,'data-run-id':n.runId || '',
            'data-status':n.status,style:{paddingLeft:12+12*depth,display:'flex',alignItems:'baseline',gap:6}},
            h('span',{style:{color:COLORS[n.status] || muted}},(statusIcon[n.status] || '○')+' '+n.status),
            h('span',null,[n.nodeId || n.step,n.role,n.agent || n.mode,n.children?.length ? '' : n.model || T('provider default','默认模型')].filter(Boolean).join(' · ')),
            h('time',{'data-ms':n.durationMs},n.durationMs == null ? '—' : n.durationMs+'ms'),
            n.runId && h('code',{title:n.runId,style:{color:muted}},n.runId.slice(0,8)),
            h('span',{title:summary,style:{flex:1,minWidth:0,color:muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}},summary));
        }),
        rows.length > 8 && h('button',{type:'button',onClick:() => setExpanded(!expanded)},expanded ? T('Show less','收起') : '+'+(rows.length-8)+' more'));
    }

    function AerialDock(props) {
      const [list, setList] = useState(null);
      const [usage, setUsage] = useState(null);
      const [error, setError] = useState(null);
      const [open, setOpen] = useState(false);
      const [discovery, setDiscovery] = useState(null);
      useEffect(() => {
        if (!open) return;
        let active = true;
        getJson('/providers').then(v => { if (active) setDiscovery(v); })
          .catch(() => { if (active) setDiscovery(null); });
        return () => { active = false; };
      }, [open]);
      const [showDone, setShowDone] = useState(false);
      const [now, setNow] = useState(Date.now());
      const leadStart = useRef(null);

      const leadRunning = typeof props.useSession === 'function'
        ? props.useSession((snapshot) => Boolean(snapshot && snapshot.running))
        : undefined;
      const leadTitle = typeof props.useSession === 'function'
        ? props.useSession((snapshot) => (snapshot && (snapshot.title || snapshot.name)) || '')
        : '';

      if (leadRunning && leadStart.current === null) leadStart.current = Date.now();
      if (!leadRunning) leadStart.current = null;

      const load = useCallback(async () => {
        try { setList(await getJson('/state')); setError(null); }
        catch (e) { setError(e.message); }
      }, []);
      const loadUsage = useCallback(async () => {
        try { setUsage(await getJson('/usage')); } catch { /* chips stay empty */ }
      }, []);

      useEffect(() => {
        load();
        loadUsage();
        const listTimer = setInterval(load, POLL_MS);
        const usageTimer = setInterval(loadUsage, 30000);
        const tick = setInterval(() => setNow(Date.now()), 1000);
        return () => { clearInterval(listTimer); clearInterval(usageTimer); clearInterval(tick); };
      }, [load, loadUsage]);

      const summary = list?.summary;
      const live = list?.live || [];
      const finished = list?.finished || [];
      const visibleTasks = (list?.tasks || []).filter(t => showDone || !['done','failed','blocked','completed'].includes(t.status));
      const bridgeTasks = visibleTasks.filter(t => t.source !== 'team');
      const teamDone = list?.tasks?.filter(t => t.source === 'team' && t.status === 'completed').length || 0;
      const teamTasks = visibleTasks.filter(t => t.source === 'team');
      const displayedTasks = new Set(bridgeTasks.map(t => t.id));
      const standalone = run => bridgeTasks.length <= 1 || !run.supervised || !displayedTasks.has(run.taskId);
      const runningCount = live.length + (leadRunning ? 1 : 0);

      return h('div', { style: { borderTop: border, padding: '4px 10px 5px', fontSize: 11, color: 'inherit' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
          h('span', {
            style: { fontWeight: 700, letterSpacing: 0.3, cursor: 'pointer', userSelect: 'none' },
            onClick: () => setOpen(!open),
          }, 'Aerial ' + (open ? '▾' : '▸')),
          h('span', {
            style: {
              fontSize: 10, padding: '0 6px', borderRadius: 99,
              border: '1px solid ' + (runningCount ? 'rgba(34,197,94,0.5)' : 'rgba(127,127,127,0.3)'),
              color: runningCount ? '#22c55e' : muted, whiteSpace: 'nowrap',
            },
          }, runningCount ? T('running ', '运行中 ') + runningCount : T('idle', '空闲')),
          h(QuotaChips, { usage }),
          h('span', { style:{fontSize:10,color:muted} }, 'Daemon · ' + (error ? 'unknown' : list?.supervisor || '…'),
            list?.taskCounts && ' · ' + list.taskCounts.running + T(' concurrent tasks',' 个并发任务')),
          error ? h('span', { style: { fontSize: 10, color: '#f59e0b' } }, T('bridge offline', '桥接离线')) : null,
          h('span', {
            style: { marginLeft: 'auto', fontSize: 10, color: muted, cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap' },
            onClick: () => setShowDone(!showDone),
          }, T('done ', '完成 ') + ((summary?.completed ?? 0) + teamDone) + (showDone ? ' ▾' : ' ▸')),
        ),
        open && discovery ? h('div', { style:{fontSize:11, color:muted} },
          discovery.providers.map(p => p.id + ' · ' + (p.available ? T('available','可用') : T('unconfigured','未配置'))).join('  |  '),
          discovery.configError ? ' · ' + discovery.configError : '') : null,
        open
          ? (
              runningCount === 0 && visibleTasks.length === 0 && !(showDone && finished.length > 0)
                ? h('div', { style: { fontSize: 10.5, color: muted, marginTop: 2 } },
                    T('This task is idle and no delegated agent is running.', '当前任务空闲，没有智能体在运行。'))
                : h('div', { style: { marginTop: 2, maxHeight: visibleTasks.length > 1 ? '48vh' : 150, overflowY: 'auto' } },
                    (bridgeTasks.length > 0 || live.length > 0 || (showDone && finished.length > 0)) && h('strong',null,'Bridge'),
                    bridgeTasks.map(task => h(TaskLine,{key:task.id,task,now,concurrent:bridgeTasks.length > 1})),
                    leadRunning
                      ? h(AgentLine, {
                          color: COLORS.running,
                          agent: 'Lead',
                          effort: T('this session', '当前会话'),
                          title: leadTitle || T('working on this task', '正在处理当前任务'),
                          time: elapsedFrom(leadStart.current, now),
                        })
                      : null,
                    live.filter(standalone).map((run) => h(AgentLine, {
                      key: run.id,
                      color: COLORS[run.status] || COLORS.running,
                      agent: (run.model && run.model !== 'null' ? run.model : run.agent),
                      effort: run.effort || '',
                      title: [run.title,run.originSessionId].filter(Boolean).join(' · '), progress: run.progress,
                      time: elapsed(run, now),
                    })),
                    showDone && finished.length > 0
                      ? h('div', { style: { marginTop: 4, borderTop: '1px dashed rgba(127,127,127,0.25)', paddingTop: 3 } },
                          finished.filter(standalone).map((run) => h(AgentLine, {
                            key: run.id,
                            color: COLORS[run.status] || '#94a3b8',
                            agent: (run.model && run.model !== 'null' ? run.model : run.agent),
                            effort: run.effort || '',
                            title: [run.title,run.originSessionId].filter(Boolean).join(' · '), progress: run.resultSummary || run.error,
                            time: elapsed(run, now),
                            dim: true,
                          })))
                      : null,
                    teamTasks.length > 0 && h('strong',null,T('Agent Teams · read-only','Agent Teams · 只读')),
                    teamTasks.map(t => h('div',{key:JSON.stringify([t.sessionId,t.id]),'data-team-session':t.sessionId},
                      [t.subject,'['+t.id+']',t.status,t.sessionId,t.owner].filter(Boolean).join(' · '))),
                  )
            )
          : null,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'agent-bridge-aerial',
          order: 40,
        }, AerialDock));
      },
    };
  },
});
