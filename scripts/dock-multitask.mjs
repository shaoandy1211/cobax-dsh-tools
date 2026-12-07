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
let state = snapshot('live');
const browser = await chromium.launch({channel:'msedge',headless:true});
try {
  const page = await browser.newPage({viewport:{width:940,height:760},locale:'en-US',deviceScaleFactor:1.5});
  await page.route('http://127.0.0.1:39520/**',route => {
    const pathname = new URL(route.request().url()).pathname;
    return route.fulfill({body:JSON.stringify(pathname==='/state'?state:pathname==='/providers'?{providers:[]}:null),
      contentType:'application/json',headers:{'access-control-allow-origin':'*'}});
  });
  await page.setContent('<meta charset=utf-8><main id="root" style="font:14px system-ui;color:#24324a"></main>');
  for (const name of ['react','react-dom']) await page.addScriptTag({
    path:path.join(path.dirname(require.resolve(name+'/package.json')),'umd',name+'.production.min.js')});
  await page.evaluate(() => {
    window.__ModuleLoader__ = {load({factory}) {
      factory(()=>window.React).apply({slots:{inject:(name,setup)=>setup(),
        register:(spec,Dock)=>ReactDOM.createRoot(document.querySelector('main')).render(React.createElement(Dock))}});
    }};
  });
  await page.addScriptTag({path:path.resolve(consumer,'node_modules/@cobax/dsh-agent-bridge/client.js')});
  await page.getByText('Aerial ▸',{exact:true}).click();
  await page.getByText('Daemon · online · 2 concurrent tasks',{exact:true}).waitFor();
  assert.equal(await page.locator('details[data-task-id]').count(),2);
  async function verify(expected) {
    for (const task of expected.tasks) {
      const block = page.locator('[data-task-id="'+task.id+'"]');
      const header = block.locator('summary');
      assert.ok((await header.innerText()).includes(task.mode));
      assert.ok((await header.innerText()).includes(task.progress.completed+'/'+task.progress.total));
      assert.equal(Number(await header.locator('time').getAttribute('data-ms')),task.elapsedMs);
      const flatten = n => [n,...n.children.flatMap(flatten)];
      const nodes = task.tree[0].children.flatMap(flatten);
      assert.equal(await block.locator('[data-node-id]').count(),Math.min(8,nodes.length));
      if (nodes.length>8) await block.getByRole('button',{name:'+'+(nodes.length-8)+' more'}).click();
      for (const n of nodes) {
        const row = block.locator('[data-node-id="'+n.nodeId+'"]');
        assert.equal(await row.isVisible(),true);
        assert.equal(await row.getAttribute('data-run-id'),n.runId || '');
        assert.equal(await row.getAttribute('data-status'),n.status);
        assert.equal(Number(await row.locator('time').getAttribute('data-ms')),n.durationMs);
        assert.equal(await row.locator('span').last().getAttribute('title'),n.summary || n.progress || '');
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
} finally { await browser.close(); }
