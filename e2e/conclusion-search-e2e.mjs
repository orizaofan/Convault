// Real local app and isolated disposable data. Browser UI + scripted task executors.
import { chromium, webkit } from 'playwright';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const base = process.env.BASE_URL;
assert(process.env.ADMIN_PASSWORD && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname));
const btn = (p, name) => p.getByRole('button', { name, exact: true });
const shot = (page, name) => process.env.SHOTS_DIR &&
  page.screenshot({ path: process.env.SHOTS_DIR + '/' + name + '-' + page.viewportSize().width + '.png' });

async function perform(agent, name, args) {
  const result = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + agent.token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
      params: { name, arguments: { ...args, idempotency_key: randomUUID() } } }),
  });
  const { result: output } = await result.json();
  assert.ok(output && !output.isError, name);
  return output.structuredContent;
}
async function deliver(agent, id, summary) {
  const run = await perform(agent, 'claim_work_item', { work_item_id: id });
  assert.ok(run.claimed);
  return perform(agent, 'submit_work_result', { run_id: run.run_id, summary });
}

const browsers = [], agents = [], errors = [];
async function login(engine, width) {
  const browser = await engine.launch();
  browsers.push(browser);
  const page = await browser.newPage({viewport:{width,height:874},locale:'zh-CN',
    isMobile:width<500,hasTouch:width<500,serviceWorkers:'block'});
  page.setDefaultTimeout(9000);
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(base);
  await page.getByLabel('用户名').fill(process.env.ADMIN_USERNAME || 'admin');
  await page.getByLabel('密码').fill(process.env.ADMIN_PASSWORD);
  await btn(page, '登录').click();
  await page.locator('.sidebar').waitFor();
  return page;
}
let chat, headers, page, owner;
try {
  owner = page = await login(chromium,1280);
  headers = {'X-CSRF-Token':(await page.context().cookies(base)).find(c=>c.name.endsWith('cv_csrf')).value};
  const request = async (method,path,data) => {
    const response = await owner.request.fetch(base+'/api'+path,{method,headers,data});
    assert.ok(response.ok(),method+' '+path+' '+response.status());
    return response.json();
  };
  const conv = await request('POST','/conversations',{title:'试点上线评审'});
  chat = '/conversations/'+conv.id;
  const report = await request('POST',chat+'/messages',{text:'试点报告 · 上传成功 198/200，目标 99%。'});
  await page.goto(base+'/#/c/'+conv.id+'/boards');
  await page.locator('.drawing-status').filter({hasText:'已保存'}).waitFor();
  const box = await page.locator('.drawing-stage canvas').last().boundingBox();
  await page.locator('label:has([data-testid="toolbar-diamond"])').first().click();
  await page.mouse.move(box.x+370,box.y+250);
  await page.mouse.down();
  await page.mouse.move(box.x+570,box.y+370,{steps:10});
  await page.mouse.up();
  await btn(page,'发送选区到对话').click();
  const preview = page.locator('.board-share');
  await preview.getByRole('textbox').fill('试点流程 · 人工复核节点');
  await btn(preview,'发送').click();
  await btn(page,'查看当前白板').waitFor();
  const board = (await request('GET',chat+'/messages')).items.find(m=>m.board_snapshot);
  for (const name of ['数据分析','质量复核','项目负责人']) {
    agents.push(await request('POST','/tokens',{name,conversation_ids:[conv.id],
      permissions:['read','append_messages','execute_work'],expires_in_days:1}));
  }
  const created = await request('POST',chat+'/collaborations',{
    client_message_id:randomUUID(), title:'试点发布安排', instructions:'检查本周上线条件',
    material_ids:[report.id,board.id], summary_executor_token_id:agents[2].id, summary_instructions:'给出建议',
    branches:['计算成功率','核对流程'].map((title,i)=>({title,instructions:title,executor_token_id:agents[i].id})),
  });
  const summary = created.work_item.work_item_id;
  const [numbers, quality] = created.collaboration.branches.map(b=>b.work_item_id);
  async function ask(wid, question) {
    const claim = await perform(agents[0],'claim_work_item',{work_item_id:wid});
    await perform(agents[0],'request_user_input',{run_id:claim.run_id,question});
  }
  await ask(numbers,'是否包含重试成功的上传？');
  await request('POST','/work-items/'+numbers+'/inputs',{kind:'answer',text:'包含，按最终状态统计。'});
  await deliver(agents[0],numbers,'成功率 99%，达到试点目标。');
  await deliver(agents[1],quality,'复核流程全部通过。');
  const result = await deliver(agents[2],summary,'同意上线。首批开放两个区域，保留人工复核。');
  const other = await request('POST',chat+'/work-items',{title:'监测窗口',instructions:'确定时长',executor_token_id:agents[0].id});
  await ask(other.work_item.work_item_id,'上线后需要观察几天？');
  const path = '/work-items/'+summary;
  const todo = () => request('GET','/work-items/continue');
  const pre = await todo();
  assert.equal(pre.attention,2);
  await page.goto(base+'/#/');
  const reviews = page.locator('.return-section[aria-label="需要你核对"]');
  await reviews.getByText('另有 2 份分工交付').click();
  await reviews.getByText('计算成功率',{exact:true}).waitFor();
  await shot(page,'reminders');
  const view = await request('GET',path+'/collaboration');
  await request('POST',path+'/confirmation',{evidence_token:view.evidence,result_message_id:result.result_message_id});
  const before = await todo();
  assert.equal(before.attention,1);
  for (const width of [1280,402,320]) {
    page = width === 1280 ? owner : await login(webkit,width);
    await page.goto(base+'/#/search');
    await page.getByLabel('搜索关键词').fill('发布');
    await btn(page,'采用记录').click();
    const card = page.locator('.result-item').filter({hasText:'试点发布安排'});
    await card.getByText('已采用',{exact:true}).waitFor();
    await btn(card,'查看依据').click();
    const links = card.locator('.conclusion-links');
    const source = k=>links.getByRole('link').filter({hasText:k}).first();
    await source('白板快照').waitFor();
    assert.equal(await links.locator('a').count(),6);
    assert.equal(await links.getByText('上线后需要观察几天？').count(),0);
    await shot(page,'sources');
    assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
    for (const kind of ['原始资料','白板快照','追问']) {
      const url = await source(kind).getAttribute('href');
      await source(kind).click();
      await page.locator('#msg-'+url.split('/').at(-1)+'.highlight').waitFor();
      if (kind === '白板快照') await btn(page,'查看当前白板').waitFor();
      await page.goBack();
      await source(kind).waitFor();
    }
    await card.locator('a.result').click();
    await page.locator('.msg.highlight').filter({hasText:'同意上线'}).waitFor();
    assert.deepEqual(await todo(),before);
    await page.goBack();
    await source('原始资料').waitFor();
    console.log('PASS',width,'adoption by title, original report, board, question, back and unrelated reminder');
  }
  await request('PATCH','/messages/'+report.id,{text:'上传成功 194/200，需重新复核。',base_revision:0});
  await page.getByText('有变更，待核对',{exact:true}).waitFor();
  await shot(page,'corrected');
  assert.deepEqual(errors,[]);
  console.log('PASS live correction');
} catch(e) {
  if (page) await shot(page,'failure');
  throw e;
} finally {
  if (chat) await owner.request.delete(base+'/api'+chat,{headers});
  for (const agent of agents) await owner.request.delete(base+'/api/tokens/'+agent.id,{headers});
  for (const browser of browsers) await browser.close();
}
