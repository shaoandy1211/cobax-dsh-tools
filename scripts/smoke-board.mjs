import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {withBoard} from './board-edge.mjs';

const pkg = path.resolve(process.argv[2],'node_modules/@cobax/dsh-agent-bridge');
const output = path.resolve(process.argv[3] || 'docs/review');
const home = fs.mkdtempSync(path.join(os.tmpdir(),'board-080-'));
process.env.DSH_AGENT_BRIDGE_HOME = home;
const {postTask,call,stopSupervisor} = await import(pathToFileURL(path.join(pkg,'bridge/supervisor.mjs')));
const {startRun} = await import(pathToFileURL(path.join(pkg,'bridge/bridge.mjs')));
const hold = 'const t=setInterval(()=>{if(require("fs").existsSync("release"))clearInterval(t)},40);';
const providers = [
  ['editor','fixture-v1','console.log("已整理接口变更与测试范围")'],
  ['tester','fixture-v2','console.log("正在比对测试快照");'+hold],
  ['validator','fixture-v1','console.log("缺少必填字段 revision");process.exitCode=1'],
].map(([id,model,code]) => ({id,type:'generic-cli',models:[model],command:process.execPath,args:['-e',code]}));
fs.writeFileSync(path.join(home,'providers.json'),JSON.stringify({providers}));
fs.writeFileSync(path.join(home,'config.json'),JSON.stringify({maxTasks:2,maxProviderRuns:2}));
fs.writeFileSync(path.join(home,'gate.cjs'),hold);
const base = {cwd:home,prompt:'核对本次接口变更',originSessionId:'A',maxRetries:0,wakeRequested:false};
const post = (id,title,spec) => postTask({...base,id,title,...spec});
const liveState = () => call('state');
async function until(check) {
  for (let i=0;i<300;i++) {
    const state = await liveState();
    if (check(state)) return state;
    await delay(60);
  }
  throw Error('Timed out waiting for board fixture state');
}

try {
  const done = await startRun({...base,agent:'editor',title:'整理接口变更摘要',runMode:'sync'});
  assert.equal(done.record.status,'completed');
  const failed = await startRun({...base,agent:'validator',title:'校验变更清单',originSessionId:'B',runMode:'sync'});
  assert.equal(failed.record.status,'failed');
  await post('compare','比对接口兼容性并补充测试',{mode:'chain',steps:[
    {role:'盘点',agent:'editor'}, {role:'比对',agent:'tester'}, {role:'回归',agent:'tester'},
    {role:'复核',agent:'editor'}, {role:'交付',agent:'editor'},
  ]});
  await until(s => s.tasks.find(t => t.id==='compare')?.children[1].status==='running');
  await post('review','审查验收结果',{agent:'editor',originSessionId:'B',
    gate:{cmd:'"'+process.execPath+'" gate.cjs'}});
  await until(s => s.tasks.find(t => t.id==='review')?.status==='review');
  await post('queued','更新发布文档索引',{agent:'editor',originSessionId:'B'});
  await call('teamSync',{sessionId:'B',seq:1,full:true,rows:[
    {id:'team-doc',subject:'同步术语表',status:'in_progress',ownerId:'文档组',blockedBy:[],revision:1},
  ]});
  let state = await until(s => s.tasks.find(t => t.id==='queued')?.status==='queued');
  fs.writeFileSync(path.join(home,'release'),'ok'); // freeze the actual projection for repeatable UI checks
  await withBoard(pkg,() => state,async ({page,dialog,opener,polls}) => {
    const col = name => dialog.locator('[data-column="'+name+'"]');
    const card = id => dialog.locator('[data-task-id="'+id+'"]');
    assert.deepEqual(await dialog.locator('h2').allTextContents(),['排队','运行中','待审查','已完成','失败']);
    for (const [status,id] of Object.entries({queued:'queued',running:'compare',review:'review',done:done.record.id,failed:failed.record.id})) {
      assert.equal(await col(status).locator('[data-task-id="'+id+'"]').count(),1);
    }
    assert.equal(await dialog.locator('article').count(),6,'no duplicate supervised runs');
    assert.match(await card('compare').innerText(),/chain[\s\S]*1\/5 步[\s\S]*会话 A/);
    assert.match(await card('compare').locator('.cb-meta').innerText(),/tester · fixture-v2/);
    assert.equal(await card('compare').locator('.cb-row').count(),4);
    assert.match(await card('compare').locator('time').first().innerText(),/^\d+:\d\d$/);
    assert.ok(await card('team-doc').getByText('TEAM 只读').isVisible());
    assert.ok(await card(failed.record.id).getByRole('button',{name:'重试'}).isVisible());
    assert.ok(await card('review').getByRole('button',{name:'↗ 回答 / 审查'}).isVisible());
    for (const [theme,rgb] of [['dark','rgb(17, 17, 19)'],['light','rgb(246, 246, 247)']]) {
      await page.evaluate(dark => document.body.toggleAttribute('data-ds-dark-theme',dark),theme==='dark');
      assert.equal(await dialog.evaluate(el => getComputedStyle(el).backgroundColor),rgb);
      await page.screenshot({path:path.join(output,'board-v0.8.0-'+theme+'.png')});
    }
    await card('compare').getByRole('button',{name:'+1 个步骤'}).click();
    assert.equal(await card('compare').locator('.cb-row').count(),5);
    await dialog.getByRole('button',{name:'只看需我处理'}).click();
    assert.equal(await dialog.locator('article').count(),2);
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'detached'});
    assert.equal(await opener.evaluate(el => el===document.activeElement),true);
    const closedPolls = polls();
    await delay(2800);
    assert.equal(polls(),closedPolls,'closed board does not poll');
    assert.notEqual(await page.evaluate(() => getComputedStyle(document.documentElement).overflow),'hidden');
    await opener.click();
    assert.equal(await dialog.getByRole('button',{name:'只看需我处理'}).getAttribute('aria-pressed'),'true');
    await dialog.getByRole('button',{name:'全部来源'}).click();
    assert.equal(await card('compare').locator('.cb-row').count(),5);
    await card(failed.record.id).getByRole('button',{name:'日志'}).click();
    assert.match(await card(failed.record.id).getByRole('status').innerText(),new RegExp(failed.record.id));
    await card(failed.record.id).getByRole('button',{name:'重试'}).click();
    assert.match(await card(failed.record.id).getByRole('status').innerText(),/重新派发/);
    await card('review').getByRole('button',{name:'↗ 回答 / 审查'}).click();
    await dialog.waitFor({state:'detached'});
    assert.equal(await page.evaluate(() => window.openedSession),'B');
    await opener.click();
    await page.mouse.click(4,2);
    await dialog.waitFor({state:'detached'});
    await opener.click();
    assert.equal(await dialog.evaluate(el => el.matches(':modal')),true);
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overflow),'hidden');
    const aggregate = structuredClone(state.tasks.find(t => t.id==='compare'));
    aggregate.id = 'aggregate-review';
    aggregate.tree[0].reviewing = true;
    const blocked = {...state.tasks.find(t => t.id==='queued'),id:'blocked',status:'blocked'};
    state = {...state,tasks:[...state.tasks,blocked,aggregate,...Array.from({length:52},(_,i) => ({
      id:'mirror-'+i,sessionId:'A',source:'team',subject:'Mirror '+i,status:'completed',
    }))]};
    await card('blocked').waitFor();
    assert.equal(await col('review').locator('[data-task-id="aggregate-review"]').count(),1);
    assert.equal(await col('failed').locator('.blocked').count(),1);
    assert.equal(await col('done').locator('article').count(),50);
    await col('done').getByRole('button',{name:'下一页'}).click();
    assert.equal(await col('done').locator('article').count(),3);
    await dialog.getByRole('button',{name:'关闭看板'}).click();
    await dialog.waitFor({state:'detached'});
    console.log('PASS Edge: five live daemon states, fields, Team, tree, filters, source action, dismissal, polling, pagination, both host themes');
  });
} finally {
  fs.writeFileSync(path.join(home,'release'),'ok');
  await until(s => !s.live.length && s.tasks.filter(t => t.source==='bridge').every(t => t.endedAt)).finally(async () => {
    await stopSupervisor();
    fs.rmSync(home,{recursive:true,force:true});
  });
}
