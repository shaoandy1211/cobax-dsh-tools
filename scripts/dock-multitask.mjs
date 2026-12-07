import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// Run against the two snapshots from live-tree.mjs --dock. Set NODE_PATH to
// Playwright and React 18 UMD dependencies when they are installed separately.
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const [home,consumer,screenshot] = process.argv.slice(2);
const snapshot = name => JSON.parse(fs.readFileSync(path.join(home,'dock-'+name+'.json'),'utf8'));
// Use --collapse instead of a snapshot directory for the deterministic toggle regression.
const collapse = home === '--collapse';
const fixtureRun = (id,title,status,agent,model,session) => ({
  id,title,status,agent,model,originSessionId:session,startedAt:'2026-12-07T01:00:00Z',
  ...(status === 'running' ? {progress:'Processing '+title} : {endedAt:'2026-12-07T01:00:12Z',resultSummary:title+' verified'}),
});
const fixture = {
  supervisor:'online', summary:{completed:2},
  live:[fixtureRun('a','Validate schema','running','codex','gpt-5','Session A'),
    fixtureRun('b','Compare outputs','running','kimi','kimi-k2','Session B')],
  finished:[fixtureRun('c','Check references','completed','codex','gpt-5','Session A'),
    fixtureRun('d','Review metrics','completed','kimi','kimi-k2','Session B')],
  tasks:[{source:'team',sessionId:'Session B',id:'task-1',subject:'Approve report',status:'completed',owner:'Reviewer'}],
};
let state = collapse ? fixture : snapshot('live');
let providerRequests = 0;
const browser = await chromium.launch({channel:'msedge',headless:true});
try {
  const page = await browser.newPage({viewport:{width:940,height:760},locale:'en-US',deviceScaleFactor:1.5});
  if (collapse) await page.clock.setFixedTime(new Date('2026-12-07T01:00:24Z'));
  await page.route('http://127.0.0.1:39520/**',route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/providers') providerRequests++;
    return route.fulfill({body:JSON.stringify(pathname==='/state'?state:pathname==='/providers'?{providers:['copilot','codex','kimi','opencode','dsh-native'].map(id => ({id,available:true}))}:null),
      contentType:'application/json',headers:{'access-control-allow-origin':'*'}});
  });
  await page.setContent('<meta charset=utf-8><main id="root" style="font:14px system-ui;color:#24324a"></main>');
  if (collapse) await page.addStyleTag({content:'main { background:#192330; color:#e5eaf1 !important; padding:8px; }'});
  for (const name of ['react','react-dom']) await page.addScriptTag({
    path:path.join(path.dirname(require.resolve(name+'/package.json')),'umd',name+'.production.min.js')});
  await page.evaluate(() => {
    window.__ModuleLoader__ = {load({factory}) {
      factory(()=>window.React).apply({slots:{inject:(name,setup)=>setup(),
        register:(spec,Dock)=>ReactDOM.createRoot(document.querySelector('main')).render(React.createElement(Dock))}});
    }};
  });
  await page.addScriptTag({path:path.resolve(consumer,'node_modules/@cobax/dsh-agent-bridge/client.js')});
  if (collapse) {
    const aerial = page.getByRole('button',{name:/^Aerial /});
    const done = page.getByRole('button',{name:/^done /});
    const active = page.getByRole('region',{name:'Active'});
    const history = page.getByRole('region',{name:'History'});
    async function check(open,showDone) {
      assert.equal(await aerial.getAttribute('aria-expanded'),String(open));
      assert.equal(await done.getAttribute('aria-expanded'),String(showDone));
      assert.equal(await done.innerText(),'done 3 '+(showDone ? '▾' : '▸'));
      assert.ok(await page.getByText('running 2',{exact:true}).isVisible());
      for (const r of fixture.live) assert.ok(await active.getByText(r.title,{exact:false}).first().isVisible());
      assert.equal(await active.getByText('Processing Validate schema',{exact:true}).count(),Number(open));
      for (const title of ['Check references','Review metrics','Approve report']) {
        assert.equal(await active.getByText(title,{exact:false}).count(),0);
        assert.equal(await page.getByText(title,{exact:false}).first().isVisible(),showDone);
      }
      assert.doesNotMatch(await page.locator('main').innerText(),/available|unconfigured/i);
      assert.equal(providerRequests,0);
    }
    await page.getByText('running 2',{exact:true}).waitFor();
    await check(false,false);
    await aerial.click();
    await check(true,false);
    await done.click();
    await check(true,true);
    await aerial.click();
    await check(false,true);
    assert.ok(await history.getByText('Bridge',{exact:true}).isVisible());
    assert.ok(await history.locator('[data-team-session="Session B"]').isVisible());
    await history.locator('summary').first().click();
    await history.getByText('Check references verified',{exact:true}).waitFor();
    assert.match(await history.innerText(),/✓ completed/);
    assert.match(await history.innerText(),/12s/);
    assert.equal(await active.getByText('24s',{exact:true}).count(),2);
    assert.match(await history.innerText(),/gpt-5/);
    await page.locator('main').screenshot({path:screenshot});
    await done.click();
    await check(false,false);

    // A subsequent poll moves a stopped/failed task to history and keeps a queued run active.
    state = {...fixture,live:[{...fixture.live[0],status:'queued',title:'Queued review'}],
      tasks:['failed','stopped'].map(status => ({id:status,title:status+' task',status,mode:'single',
        children:[],elapsedMs:12000,progress:{completed:1,total:1}}))};
    state.tasks.push({id:'mixed',title:'Review changes',status:'running',mode:'chain',originSessionId:'Session A',
      elapsedMs:24000,progress:{completed:1,total:2},tree:[{children:[
        {nodeId:'prior',status:'completed',runId:'c',children:[]},
        {nodeId:'next',status:'queued',children:[]},
      ]}]});
    await active.getByText(/Queued review/).waitFor();
    await aerial.click();
    const mixed = active.locator('[data-task-id="mixed"]');
    await mixed.locator('summary').click();
    assert.ok(await mixed.locator('[data-node-id="next"]').isVisible());
    assert.equal(await mixed.locator('[data-node-id="prior"]').count(),0);
    assert.equal(await active.locator('[data-task-id]').count(),1);
    await done.click();
    for (const status of ['failed','stopped']) assert.ok(await history.locator('[data-task-id="'+status+'"]').isVisible());
    console.log('PASS Edge: independent toggles, counts, sources, session labels, result disclosure, queued and terminal tasks, no provider row');
  } else {
    await page.getByText('Aerial ▸',{exact:true}).click();
    await page.getByText('Daemon · online · 2 concurrent tasks',{exact:true}).waitFor();
    assert.equal(await page.locator('details[data-task-id]').count(),2);
    const liveSnapshot = state;
    async function verify(expected) {
      for (const task of expected.tasks) {
        const block = page.locator('[data-task-id="'+task.id+'"]');
        const header = block.locator(':scope > summary');
        assert.ok((await header.innerText()).includes(task.mode));
        assert.ok((await header.innerText()).includes(task.progress.completed+'/'+task.progress.total));
        assert.equal(Number(await header.locator('time').getAttribute('data-ms')),task.elapsedMs);
        const flatten = n => expected === liveSnapshot && ['done','completed','failed','stopped','blocked','timeout','skipped'].includes(n.status)
          ? [] : [n,...n.children.flatMap(flatten)];
        const nodes = task.tree[0].children.flatMap(flatten);
        assert.equal(await block.locator('[data-node-id]').count(),Math.min(8,nodes.length));
        if (nodes.length>8) await block.getByRole('button',{name:'+'+(nodes.length-8)+' more'}).click();
        for (const n of nodes) {
          const row = block.locator('[data-node-id="'+n.nodeId+'"]');
          assert.equal(await row.isVisible(),true);
          assert.equal(await row.getAttribute('data-run-id'),n.runId || '');
          assert.equal(await row.getAttribute('data-status'),n.status);
          assert.equal(Number(await row.locator('time').getAttribute('data-ms')),n.durationMs);
          const summary = n.summary || n.progress || '';
          if (expected !== liveSnapshot && summary) assert.equal(await row.locator('details > div').textContent(),summary);
          else assert.equal(await row.locator('span').last().getAttribute('title'),summary);
          const label = await row.innerText();
          for (const field of [n.agent,n.model,n.status,n.durationMs+'ms',n.runId?.slice(0,8)].filter(Boolean)) assert.ok(label.includes(field),field);
        }
        if (nodes.length>8) await block.getByRole('button',{name:'Show less'}).click();
        console.log('PASS DOM',task.id,task.mode,task.progress.completed+'/'+task.progress.total,nodes.length,'nodes',task.elapsedMs+'ms');
      }
    }
    await verify(state);
    await page.locator('main').screenshot({path:screenshot});
    state = snapshot('done');
    await page.getByText('Daemon · online · 0 concurrent tasks',{exact:true}).waitFor();
    await page.getByText(/^done \d+ ▸$/).click();
    await verify(state);
    // Exercise the legacy standalone layout with a real run row and no supervisor task.
    const run = snapshot('live').live[0];
    state = {...state,live:[{...run,supervised:false,taskId:null}],finished:[],tasks:[]};
    await page.locator('[data-task-id]').first().waitFor({state:'detached'});
    assert.equal(await page.getByText(run.model || run.agent,{exact:true}).isVisible(),true);
    assert.ok((await page.locator('main').innerText()).includes(run.title));
    console.log('PASS standalone run row');
  }
} finally { await browser.close(); }
