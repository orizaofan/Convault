import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
const trace = {
  id:'tr_1', work_item_id:'wi_1', work_title:'整理项目周报', token_id:'tok_1', token_name:'Tester',
  source:'mcp', duration_ms:321, ok:false, tool_name:'claim_work_item', error_code:'conflict',
  error_message:'Error executing tool claim_work_item: 1 validation error for claim_work_itemArguments\nkey Field required',
  created_at:'2026-12-13T02:00:00Z', summary:{},
};
const actions = [
  ['read_attachment', '读取附件'],
  ['store_text_file', '保存文本文件'],
  ['request_work', '请求协作'],
  ['list_agent_inbox', '查看智能体收件箱'],
  ['acknowledge_agent_inbox', '确认收件'],
];
const items = [trace, ...actions.map(([tool_name], index) => ({
  ...trace, id:'tr_' + (index + 2), tool_name, ok:true, error_code:null, error_message:null,
}))];
for (const [engine,width] of [[webkit,320],[webkit,402],[chromium,1360]]) {
  const browser = await engine.launch();
  try {
    for (const role of ['personal','member','admin']) {
      const page = await browser.newPage({ viewport:{width,height:874}, locale:'zh-CN', serviceWorkers:'block' });
      page.setDefaultTimeout(6000);
      const space = {id:7,name:'项目',role,status:'active'};
      const personal = role === 'personal';
      await mockApi(page,{
        '/api/spaces':list(personal ? [] : [space]), '/api/spaces/7':space,
        '/api/tokens':list([{id:'tok_1',name:'Tester',active:true}]),
        '/api/ops/traces':{items,stats:{total_24h:items.length,errors_24h:1,active_tokens_24h:1}},
      });
      const requests = [];
      await page.route('**/api/ops/traces/export*', route => {
        requests.push(new URL(route.request().url()).searchParams);
        if (requests.length === 1) return route.fulfill({status:503});
        return route.fulfill({contentType:'text/csv; charset=utf-8',body:'id,ok\r\ntr_1,False\r\n'});
      });
      const link = page.getByRole('link',{name:'调用追踪',exact:true});
      await page.goto(base + (personal ? '/#/settings/account' : '/#/w/7/settings/traces'));
      const directory = page.locator('.cv-settings-title');
      if (personal) {
        if (width <= 760) await directory.click();
        await link.waitFor();
        await link.click();
      }
      if (width === 402) {
        await page.setViewportSize({width:320, height:640});
        const labels = page.locator('.traces-stats dt');
        await labels.first().waitFor();
        assert.ok(await labels.evaluateAll(nodes => nodes.every(el =>
          el.offsetHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1 && el.scrollWidth <= el.clientWidth + 1
        )), 'narrow trace labels should fit on one line');
        await page.setViewportSize({width, height:874});
      }
      await page.locator('.wf-group summary .tag.err').waitFor();
      assert.equal(await page.locator('.wf-group[open]').count(),0);
      if (width <= 760) await directory.click();
      assert.equal(await link.getAttribute('aria-current'),'page');
      if (width <= 760) {
        await page.goBack();
        await page.locator('.settings-content').waitFor();
        // Closing the directory focuses the title one frame later, which can take the text typed below.
        await page.waitForFunction(() => document.activeElement?.matches('.cv-settings-title'));
      }
      if (personal) {
        await page.getByRole('button', { name:'按时间', exact:true }).click();
        const timeline = page.locator('.trace-run');
        for (const [, label] of actions) await timeline.getByText(label, {exact:true}).first().waitFor();
        const receipt = timeline.locator('.trace-line').filter({hasText:'确认收件'}).first();
        assert.equal(await receipt.locator('.trace-tool').textContent(), 'acknowledge_agent_inbox');
        assert.ok(await receipt.evaluate(el => el.scrollWidth <= el.clientWidth));
        await receipt.click();
        const raw = page.locator('.trace-detail dd.trace-tool');
        await raw.waitFor();
        assert.equal(await raw.textContent(), 'acknowledge_agent_inbox');
        assert.equal(await raw.evaluate(el => getComputedStyle(el).wordBreak), 'normal');
        await receipt.click();
        const line = timeline.locator('.trace-line').filter({hasText:'缺少必填参数'}).first();
        await line.getByText('失败 · 缺少必填参数').waitFor();
        assert.ok(!(await line.innerText()).includes('validation error'));
        await line.click();
        await page.locator('.trace-detail').getByText(/validation error/).waitFor();
        await page.getByRole('button', { name:'按任务', exact:true }).click();
      }
      const show = page.getByRole('button',{name:'导出日志'});
      if (role === 'member') {
        assert.equal(await show.count(),0);
      } else {
        if (width <= 760) await page.getByRole('button',{name:'筛选',exact:true}).click();
        const noise = page.getByLabel('隐藏心跳轮询');
        const errors = page.getByLabel('仅看失败');
        await noise.uncheck();
        await errors.check();
        assert.ok(await noise.isDisabled());
        assert.equal(await page.locator('.trace-filter-toggle .filters-count').textContent(), '1');
        await errors.uncheck();
        assert.equal(await noise.isChecked(), false);
        await noise.check();
        const tool = page.getByLabel('按工具名筛选');
        await tool.fill('claim_work_item');
        await page.getByLabel('仅看失败').check();
        assert.equal(await tool.inputValue(),'claim_work_item');
        await show.click();
        const download = page.getByRole('button',{name:'下载 CSV'});
        await download.click();
        await page.locator('.trace-export [role=alert]').waitFor();
        assert.ok(await page.locator('.settings-content').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        const [file] = await Promise.all([page.waitForEvent('download'),download.click()]);
        assert.match(file.suggestedFilename(),/^convault-traces-.*\.csv$/);
        assert.equal(await file.failure(),null);
        assert.equal(requests.length,2);
        for (const params of requests) {
          assert.equal(params.get('format'),'csv');
          assert.equal(params.get('space_id'),personal ? null : '7');
          assert.equal(params.get('tool_name'),'claim_work_item');
          assert.equal(params.get('only_errors'),'true');
          assert.equal(params.get('hide_noise'),'true');
          assert.equal(params.has('limit'),false);
        }
        assert.equal(await page.locator('.trace-export [role=alert]').count(),0);
      }
      await page.close();
    }
    console.log(engine.name(),width,'trace menu, permissions, filters, retry and download passed');
  } finally {
    await browser.close();
  }
}
