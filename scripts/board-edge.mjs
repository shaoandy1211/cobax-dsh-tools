import assert from 'node:assert/strict';
import path from 'node:path';
import {createRequire} from 'node:module';

// Use the installed React 18 UMD bundles and Playwright's msedge channel.
export async function withBoard(pkg,readState,verify) {
  const require = createRequire(import.meta.url);
  const {chromium} = require('playwright');
  const browser = await chromium.launch({channel:'msedge',headless:true});
  try {
    const page = await browser.newPage({viewport:{width:1500,height:780},locale:'zh-CN'});
    const errors = [];
    let polls = 0;
    page.on('pageerror',error => errors.push(error.message));
    await page.route('http://127.0.0.1:39520/board-test',route => route.fulfill({contentType:'text/html;charset=utf-8',
      body:'<!doctype html><meta charset=utf-8><style>body{margin:0;height:130vh;background:#f6f6f7}body[data-ds-dark-theme]{background:#111113}#dock{position:fixed;inset:auto 0 0}</style><body><main id="dock"></main><div data-shell-overlay></div>'}));
    await page.route('http://127.0.0.1:39520/state',async route => {
      polls++;
      await route.fulfill({json:await readState()});
    });
    await page.goto('http://127.0.0.1:39520/board-test');
    for (const name of ['react','react-dom']) await page.addScriptTag({
      path:path.join(path.dirname(require.resolve(name+'/package.json')),'umd',name+'.production.min.js')});
    await page.evaluate(() => {
      const slots = {'conversation.composer.dock':'#dock','shell.overlay':'[data-shell-overlay]'};
      window.__ModuleLoader__ = {load({factory}) {
        factory(() => React).apply({
          uiWorkspace:{openSession:id => {window.openedSession=id;}},
          slots:{inject:(name,attach) => {if (slots[name]) attach();},register:(spec,Component) => {
            ReactDOM.createRoot(document.querySelector(slots[spec.name])).render(React.createElement(Component,spec.inject?.()));
          }},
        });
      }};
    });
    await page.addScriptTag({path:path.join(pkg,'client.js')});
    const opener = page.getByRole('button',{name:'任务看板 ▸'});
    await opener.click();
    const dialog = page.getByRole('dialog',{name:'任务看板'});
    await dialog.locator('article').first().waitFor();
    await verify({page,dialog,opener,polls:() => polls});
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
}
