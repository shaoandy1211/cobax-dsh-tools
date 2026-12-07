import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {withBoard} from './board-edge.mjs';

// Read the paired projections captured by live-tree.mjs --dock, or use --collapse.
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
const pkg = path.resolve(consumer,'node_modules/@cobax/dsh-agent-bridge');
await withBoard(pkg,() => state,async ({page,dialog,opener}) => {
  if (collapse) {
    assert.equal(await dialog.locator('[data-column="running"] article').count(),2);
    assert.equal(await dialog.locator('[data-column="done"] article').count(),3);
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'detached'});
    assert.match(await page.locator('#dock').innerText(),/运行 2 · 排队 0 · 待处理 0 · 完成 3/);
    await opener.click();
  } else {
    for (const t of state.tasks) {
      const card = dialog.locator('[data-task-id="'+t.id+'"]');
      assert.ok((await card.innerText()).includes(t.mode));
      assert.ok((await card.innerText()).includes(t.progress.completed+'/'+t.progress.total));
    }
  }
  await page.screenshot({path:screenshot});
  if (!collapse) {
    state = snapshot('done');
    for (const t of state.tasks) await dialog.locator('[data-column="done"] [data-task-id="'+t.id+'"]').waitFor();
  }
  console.log('PASS Edge task board and dock counts');
});
