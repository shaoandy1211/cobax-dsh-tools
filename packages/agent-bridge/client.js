window.__ModuleLoader__.load({
  id: '@cobax/dsh-agent-bridge',
  factory(require) {
    const React = require('react');
    const { createElement: h, useState, useRef, useEffect, useLayoutEffect, useSyncExternalStore } = React;
    const T = (en, zh) => /^zh/i.test(navigator.language) ? zh : en;
    const columns = {
      queued:T('Queued','排队'), running:T('Running','运行中'), review:T('Review','待审查'),
      done:T('Done','已完成'), failed:T('Failed','失败'),
    };
    const button = (label, props) => h('button', {type:'button', ...props}, label);
    const needsAction = card => card.column === 'review' || card.column === 'failed';
    const pageSize = 50;

    function duration(ms) {
      if (!Number.isFinite(ms)) return '—';
      const seconds = Math.max(0, Math.floor(ms / 1000));
      return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2,'0');
    }

    function taskColumn(status) {
      switch (status) {
        case 'completed': case 'done': return 'done';
        case 'blocked': case 'failed': case 'timeout': case 'stopped': case 'skipped': return 'failed';
        case 'review': return 'review';
        case 'running': case 'in_progress': return 'running';
        default: return 'queued';
      }
    }

    function project(state) {
      const cards = [];
      const represented = new Set();
      const runs = [...state.live, ...state.finished];
      const byId = new Map(runs.map(run => [run.id,run]));
      for (const task of state.tasks) {
        const team = task.source === 'team';
        const session = task.originSessionId || task.sessionId;
        const key = JSON.stringify(team ? ['team',session,task.id] : ['task',task.id]);
        const rows = [];
        function visit(node,depth) {
          const status = node.reviewing ? 'review' : node.status;
          rows.push({...node,status,depth});
          if (node.runId) represented.add(node.runId);
          node.children?.forEach(child => visit(child,depth+1));
        }
        const root = Array.isArray(task.tree) ? task.tree[0] : task.tree;
        (task.children || root?.children || []).forEach(node => visit(node,0));
        const leaves = rows.filter(node => !node.children?.length);
        let column = taskColumn(task.status);
        const blocked = task.status === 'blocked' || (team && column !== 'done' && task.blockedBy?.length > 0);
        if (blocked) column = 'failed';
        if (column === 'running' && (root?.reviewing || rows.some(n => n.status === 'review'))) column = 'review';
        const current = leaves.find(n => n.status === column) ||
          (column === 'failed' ? leaves.find(n => taskColumn(n.status) === 'failed') : null) ||
          (column === 'done' ? leaves.at(-1) : leaves.find(n => ['running','queued','pending'].includes(n.status))) || leaves.at(-1);
        const run = byId.get(current?.runId);
        const progress = task.progress || (task.total != null ? {completed:task.settled,total:task.total} : null);
        cards.push({key,id:task.id,team,blocked,column,session,title:task.title || task.subject,
          mode:task.mode || 'single', progress,rows, agent:current?.agent || run?.agent || task.owner,
          model:current?.model || run?.model, ms:task.elapsedMs, credits:task.spent?.credits,
          desc:(team && blocked ? T('Waiting for ','等待依赖 ')+task.blockedBy.join(', ') : '') ||
            (column === 'failed' || column === 'done' ? task.summary : '') ||
            current?.progress || current?.summary || run?.progress || task.summary || columns[column],
          runId:current?.runId});
      }
      for (const run of runs) {
        if (run.supervised || represented.has(run.id)) continue;
        const column = taskColumn(run.status);
        const end = run.endedAt ? Date.parse(run.endedAt) : Date.parse(state.generatedAt) || Date.now();
        cards.push({key:JSON.stringify(['run',run.id]),id:run.id,runId:run.id,column,session:run.originSessionId,
          blocked:run.status === 'blocked',title:run.title || run.id, mode:'single', rows:[],agent:run.agent,model:run.model,
          progress:{completed:['done','failed'].includes(column) ? 1 : 0,total:1},
          desc:run.resultSummary || run.error || run.progress || columns[column], ms:end-Date.parse(run.startedAt),
          credits:run.usage?.aiCredits ?? run.estimatedCredits});
      }
      return cards;
    }

    // Both DSH slots are independent React roots. Keep one owner for requests and snapshots.
    const subscribers = new Set();
    let snapshot = {open:false,cards:[],loaded:false,error:false};
    const subscribe = fn => { subscribers.add(fn); return () => subscribers.delete(fn); };
    const useBoard = () => useSyncExternalStore(subscribe, () => snapshot);
    function publish(change) {
      snapshot = {...snapshot,...change};
      for (const fn of subscribers) fn();
    }
    const close = () => publish({open:false});
    async function refresh(signal) {
      try {
        const response = await fetch('http://127.0.0.1:39520/state',{cache:'no-store',signal});
        if (!response.ok) throw Error('offline');
        const cards = project(await response.json());
        if (!signal.aborted) publish({cards,loaded:true,error:false});
      } catch {
        if (!signal.aborted) publish({error:true});
      }
    }

    // Scope localStorage preferences to this desktop tab, including reloads.
    function preferenceKey() {
      const name = 'cobax.board.session';
      const session = sessionStorage.getItem(name) || crypto.randomUUID();
      sessionStorage.setItem(name,session);
      return 'cobax.board.v1.'+session;
    }
    function readPrefs() {
      try { return JSON.parse(localStorage.getItem(preferenceKey())) || {}; }
      catch { return {}; }
    }

    function Dock({useSession}) {
      const leadRunning = useSession?.(session => !!session?.running);
      const previous = useRef(leadRunning);
      useEffect(() => {
        if (previous.current !== leadRunning) window.dispatchEvent(new Event('cobax:lead-activity'));
        previous.current = leadRunning;
      },[leadRunning]);
      const {open,cards,loaded,error} = useBoard();
      const count = status => loaded ? cards.filter(card => card.column === status).length : '…';
      return h('div',{className:'cb-ui cb-dock'},
        h('strong',null,'Aerial'),
        h('span',null,'· '+T('Running ','运行 ')+count('running')+' · '+T('Queued ','排队 ')+count('queued')+
          ' · '+T('Needs attention ','待处理 ')+(loaded ? cards.filter(needsAction).length : '…')+
          ' · '+T('Done ','完成 ')+count('done')+(error ? T(' · Offline',' · 离线') : '')),
        button(T('Task board ▸','任务看板 ▸'),{'aria-haspopup':'dialog','aria-expanded':open,onClick:() => publish({open:true})}));
    }

    const css = `
.cb-ui {
  --bg:#f6f6f7; --panel:#fff; --card:#fff; --hover:#f4f4f5; --selected:#ebebee;
  --line:#e4e4e7; --soft:#f0f0f2; --fg:#18181b; --muted:#52525b; --faint:#8b8d94;
  --running:#1a7f37; --queued:#8b8d94; --review:#9a6700; --done:#0969da; --failed:#cf222e;
  --chip:rgba(24,24,27,.07); --scrim:rgba(18,18,20,.35);
  color:var(--fg); font:13px/1.45 "Segoe UI",system-ui,sans-serif;
}
body[data-ds-dark-theme] .cb-ui {
  --bg:#111113; --panel:#161618; --card:#1c1c1f; --hover:#232326; --selected:#2a2a2e;
  --line:#2c2c30; --soft:#222225; --fg:#ededef; --muted:#9ca0a8; --faint:#6b6f76;
  --running:#3ba55d; --queued:#6b6f76; --review:#d29922; --done:#539bf5; --failed:#e5534b;
  --chip:rgba(148,148,152,.22); --scrim:rgba(0,0,0,.58);
}
.cb-ui, .cb-ui * { box-sizing:border-box }
.cb-ui button { appearance:none; cursor:pointer; border:1px solid var(--line); border-radius:6px;
  background:var(--card); color:var(--muted); line-height:1.55; font-family:inherit;
  font-size:11.5px; font-weight:500; padding:3px 9px }
.cb-ui button:hover { color:var(--fg); background:var(--hover) }
.cb-ui button:focus-visible { outline:2px solid var(--muted); outline-offset:2px }
.cb-ui button[aria-pressed=true] { color:var(--bg); background:var(--fg); border-color:var(--fg) }
.cb-dock { display:flex; align-items:center; gap:8px; padding:4px 10px; border-top:1px solid var(--line);
  color:var(--muted); font-size:12px; white-space:nowrap; min-width:0 }
.cb-dock span { overflow:hidden; text-overflow:ellipsis }
.cb-dock button { flex:none; margin-left:auto }
dialog.cb-board { position:fixed; inset:0; width:100%; max-width:none; height:calc(100% - 52px);
  max-height:none; padding:0; margin:auto; border:1px solid var(--line); background:var(--bg);
  overscroll-behavior:contain; overflow:hidden }
.cb-board[open] { display:flex; flex-direction:column }
.cb-board::backdrop { background:var(--scrim,rgba(0,0,0,.45)) }
html:has(dialog.cb-board[open]), body:has(dialog.cb-board[open]) { overflow:hidden }
.cb-toolbar,.cb-head,.cb-title,.cb-badges,.cb-meta,.cb-row { display:flex; align-items:center }
.cb-toolbar { padding:10px 18px 8px; gap:8px; flex-wrap:wrap }
.cb-toolbar h1 { font-size:14px; font-weight:600; margin:0 }
.cb-count { background:var(--chip); color:var(--muted); padding:0 7px; border-radius:99px; font-size:10px; font-weight:700 }
.cb-filters { display:flex; gap:6px; margin-left:auto }
.cb-cols { flex:1; min-height:0; display:flex; gap:12px; padding:6px 18px 16px; overflow-x:auto; overscroll-behavior:contain }
.cb-col { flex:1 1 0; min-width:230px; max-width:360px; min-height:0; display:flex; flex-direction:column;
  background:var(--panel); border:1px solid var(--soft); border-radius:12px }
.cb-head { gap:8px; padding:9px 12px 7px; border-bottom:1px solid var(--soft) }
.cb-head h2 { font-size:12px; font-weight:600; margin:0 }
.cb-dot { width:7px; height:7px; border-radius:50%; background:var(--status) }
.cb-body { flex:1; overflow-y:auto; overscroll-behavior:contain; padding:9px }
.cb-card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:9px 11px; margin-bottom:9px }
.cb-card:hover { border-color:var(--faint) }
.cb-card.team { border-style:dashed }
.cb-card.failed { border-left:2.5px solid var(--failed) }
.cb-card.blocked { border-left:2.5px solid var(--review) }
.cb-title { gap:8px }
.cb-icon { width:24px; height:24px; flex:none; display:grid; place-items:center; border-radius:7px;
  background:var(--hover); color:var(--muted) }
.cb-title strong { font-size:13px; font-weight:600; flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.cb-num,.cb-count { font-family:ui-monospace,Consolas,monospace; font-variant-numeric:tabular-nums }
.cb-num { color:var(--muted); font-size:10.5px }
.cb-badges { gap:5px; margin-top:6px; flex-wrap:wrap }
.cb-badge,.cb-session { border:1px solid var(--line); border-radius:5px; background:var(--hover);
  padding:0 5px; color:var(--muted); font-size:10.5px; font-weight:500 }
.cb-session { background:transparent; color:var(--faint); border-color:var(--soft); border-radius:99px;
  font-size:9.5px; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.cb-desc { margin:5px 0 0; font-size:12px; color:var(--muted); display:-webkit-box; -webkit-line-clamp:2;
  -webkit-box-orient:vertical; overflow:hidden; overflow-wrap:anywhere }
.cb-tree { border-top:1px dashed var(--soft); margin-top:7px; padding-top:5px }
.cb-tree button { background:transparent; border:0; padding:1px 3px; font-size:10.5px }
.cb-row { gap:4px; font-size:10.5px; color:var(--muted); border-left:2px solid var(--line); padding:2px 0 }
.cb-row::before { content:""; width:12px; flex:none; height:1px; background:var(--line) }
.cb-row span:nth-child(2) { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.cb-row time { margin-left:auto; white-space:nowrap; font-size:9.5px }
.cb-meta { gap:6px; flex-wrap:wrap; margin-top:7px; color:var(--muted); font-size:10.5px; overflow-wrap:anywhere }
.cb-actions { display:flex; gap:4px; margin-left:auto }
.cb-actions button { padding:1px 6px; font-size:10.5px }
.cb-bar { margin-top:7px; height:3px; overflow:hidden; background:var(--chip); border-radius:99px }
.cb-bar i { display:block; height:100%; background:var(--running) }
.cb-note { font-size:11px; color:var(--muted); overflow-wrap:anywhere }
.cb-page { display:flex; justify-content:space-between; gap:4px }
`;

    function TaskCard({card,prefs,change,openSession}) {
      const [notice,setNotice] = useState('');
      const {key,id,title,mode,rows,column,team,session,progress} = card;
      const expanded = prefs.trees?.[key] ?? (column === 'running');
      const more = prefs.more?.[key] || false;
      const who = [card.agent,card.model === 'null' ? null : card.model].filter(Boolean).join(' · ');
      const glyph = (mode === 'single' && {codex:'⌘',copilot:'◆',kimi:'✦'}[card.agent]) ||
        h('svg',{width:14,height:14,viewBox:'0 0 16 16',fill:'none',stroke:'currentColor',strokeWidth:1.4},
          h('path',{d:'M4 4v8m8-8c0 4-3 5-8 5'}),h('circle',{cx:4,cy:3,r:1.4}),
          h('circle',{cx:12,cy:3,r:1.4}),h('circle',{cx:4,cy:13,r:1.4}));
      const badge = text => h('span',{className:'cb-badge'},text);
      function source() {
        if (session && openSession) {
          openSession(session);
          close();
        } else {
          setNotice(session ? T('Open source session ','请打开来源会话 ')+session : T('No source session recorded.','未记录来源会话。'));
        }
      }
      const action = column === 'review' ? T('↗ Review','↗ 回答 / 审查') : T('↗ Source','↗ 来源');
      const credit = Number.isFinite(card.credits) ? card.credits.toLocaleString(undefined,{maximumFractionDigits:4}) : '—';
      return h('article',{className:'cb-card'+(team ? ' team' : '')+(card.blocked ? ' blocked' : column === 'failed' ? ' failed' : ''),
        'data-task-id':id,'data-team-session':team ? session : undefined},
        h('div',{className:'cb-title'},h('span',{className:'cb-icon','aria-hidden':true},glyph),
          h('strong',{title},title),h('time',{className:'cb-num'},duration(card.ms))),
        h('div',{className:'cb-badges'},badge(mode),
          progress && badge(progress.completed+'/'+progress.total+T(' steps',' 步')),
          team && badge(T('TEAM read-only','TEAM 只读')),
          h('span',{className:'cb-session',title:session},'◱ '+(session ? T('Session ','会话 ')+session : T('Local CLI','本机 / CLI')))),
        h('p',{className:'cb-desc',title:card.desc},card.desc),
        rows.length > 0 && h('div',{className:'cb-tree'},
          button((expanded ? '▾ ' : '▸ ')+T('Steps','子步骤')+' ('+rows.length+')',{
            'aria-expanded':expanded,onClick:() => change('trees',key,!expanded)}),
          expanded && (more ? rows : rows.slice(0,4)).map(node => {
            const step = [node.role || node.nodeId || node.step,node.agent || node.mode,node.model].filter(Boolean).join(' · ');
            const status = taskColumn(node.status);
            return h('div',{className:'cb-row',key:node.nodeId || node.step,
              title:[step,node.status,node.progress || node.summary].filter(Boolean).join(' · '),
              'data-status':node.status,style:{marginLeft:8+node.depth*12}},
              h('span',{'aria-label':node.status,style:{color:'var(--'+status+')'}},
                {done:'✓',running:'●',review:'◐',failed:'×',queued:'○'}[status]),
              h('span',null,step),h('time',{className:'cb-num'},duration(node.durationMs)));
          }),
          expanded && rows.length > 4 && button(more ? T('Show less','收起更多') : '+'+(rows.length-4)+T(' more',' 个步骤'),
            {'aria-expanded':more,onClick:() => change('more',key,!more)})),
        h('div',{className:'cb-meta'},h('span',null,who || '—'),h('span',{className:'cb-num'},credit+' cr'),
          h('div',{className:'cb-actions'},column === 'failed' && button(T('Log','日志'),{onClick:() => setNotice(
            card.runId ? 'agent_tail · '+card.runId+' · '+card.desc : id+' · '+card.desc)}),
            column === 'failed' && !team && button(T('Retry','重试'),{onClick:() => setNotice(
              T('Request a new run in the source session or CLI for ','请在来源会话或 CLI 中重新派发任务 ')+id)}),
            button(action,{onClick:source}))),
        notice && h('p',{className:'cb-note',role:'status'},notice),
        column === 'running' && progress?.total > 0 && h('div',{className:'cb-bar','aria-hidden':true},
          h('i',{style:{width:Math.min(100,progress.completed/progress.total*100)+'%'}})));
    }

    function Column({status,cards,...props}) {
      const [page,setPage] = useState(0);
      const last = Math.max(0,Math.ceil(cards.length/pageSize)-1);
      const current = Math.min(page,last);
      return h('section',{className:'cb-col','aria-label':columns[status],'data-column':status,style:{'--status':'var(--'+status+')'}},
        h('header',{className:'cb-head'},h('span',{className:'cb-dot'}),h('h2',null,columns[status]),h('span',{className:'cb-count'},cards.length)),
        h('div',{className:'cb-body'},cards.slice(current*pageSize,(current+1)*pageSize).map(card =>
          h(TaskCard,{key:card.key,card,...props})),
          last > 0 && h('div',{className:'cb-page'},button('‹',{disabled:!current,'aria-label':T('Previous page','上一页'),onClick:() => setPage(current-1)}),
            h('span',{className:'cb-num'},(current+1)+' / '+(last+1)),button('›',{disabled:current===last,'aria-label':T('Next page','下一页'),onClick:() => setPage(current+1)}))));
    }

    function Dialog({cards,error,loaded,openSession}) {
      const ref = useRef(null);
      const [prefs,setPrefs] = useState(readPrefs);
      useEffect(() => {
        try { localStorage.setItem(preferenceKey(),JSON.stringify(prefs)); } catch { /* storage may be disabled */ }
      },[prefs]);
      useLayoutEffect(() => {
        const dialog = ref.current;
        dialog.showModal();
        return () => dialog.close();
      },[]);
      function change(group,key,value) {
        setPrefs(old => ({...old,[group]:{...old[group],[key]:value}}));
      }
      const visible = prefs.attention ? cards.filter(needsAction) : cards;
      return h('dialog',{ref,className:'cb-ui cb-board','aria-labelledby':'cb-board-title',
        onCancel:event => { event.preventDefault(); close(); },
        onClick:event => {
          if (event.target !== ref.current) return;
          const rect = ref.current.getBoundingClientRect();
          if (event.clientY < rect.top || event.clientY >= rect.bottom) close();
        }},
        h('header',{className:'cb-toolbar'},h('h1',{id:'cb-board-title'},T('Task board','任务看板')),
          h('span',{className:'cb-count'},loaded ? visible.length : '…'),
          error && h('span',{className:'cb-note',role:'status'},T('Bridge offline','桥接离线')),
          h('div',{className:'cb-filters'},[false,true].map(value => button(
            value ? T('Needs attention','只看需我处理') : T('All sources','全部来源'),
            {key:String(value),'aria-pressed':!!prefs.attention===value,onClick:() => setPrefs(old => ({...old,attention:value}))})),
            button('×',{'aria-label':T('Close task board','关闭看板'),onClick:close}))),
        h('div',{className:'cb-cols'},Object.keys(columns).map(status =>
          h(Column,{key:status+'-'+!!prefs.attention,status,cards:visible.filter(c => c.column===status),prefs,change,openSession}))));
    }

    function BoardHost({openSession}) {
      const state = useBoard();
      const wasOpen = useRef(false);
      useEffect(() => {
        let request;
        let timer;
        async function poll() {
          request?.abort();
          const controller = new AbortController();
          request = controller;
          await refresh(controller.signal);
          if (state.open && !controller.signal.aborted) timer = setTimeout(poll,2500);
        }
        if (state.open || !wasOpen.current) poll();
        wasOpen.current = state.open;
        function focus() { if (!state.open) poll(); }
        window.addEventListener('focus',focus);
        window.addEventListener('cobax:lead-activity',focus);
        return () => {
          request?.abort();
          clearTimeout(timer);
          window.removeEventListener('focus',focus);
          window.removeEventListener('cobax:lead-activity',focus);
        };
      },[state.open]);
      return h(React.Fragment,null,h('style',null,css),state.open && h(Dialog,{...state,openSession}));
    }

    return {
      inject:['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock',() => ctx.slots.register({
          name:'conversation.composer.dock',id:'agent-bridge-aerial',order:40,
        },Dock));
        ctx.slots.inject('shell.overlay',() => ctx.slots.register({
          name:'shell.overlay',id:'agent-bridge-board',
          inject:() => ({openSession:ctx.uiWorkspace ? id => ctx.uiWorkspace.openSession(id) : undefined}),
        },BoardHost));
      },
    };
  },
});
