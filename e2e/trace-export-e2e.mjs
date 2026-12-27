import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
const trace = {
  id:'tr_1', work_item_id:'wi_1', work_title:'整理项目周报', token_id:'tok_1', token_name:'Tester',
  source:'mcp', duration_ms:321, ok:false, tool_name:'claim_work_item', error_code:'conflict',
  created_at:'2026-12-13T02:00:00Z', summary:{},
};
for (const [engine,width] of [[webkit,402],[chromium,1360]]) {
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
        '/api/ops/traces':{items:[trace],stats:{total_24h:1,errors_24h:1,active_tokens_24h:1}},
      });
      const requests = [];
      await page.route('**/api/ops/traces/export*', route => {
        requests.push(new URL(route.request().url()).searchParams);
        if (requests.length === 1) return route.fulfill({status:503});
        return route.fulfill({contentType:'text/csv; charset=utf-8',body:'id,ok\r\ntr_1,False\r\n'});
      });
      const toggle = page.getByRole('button',{name:'维护工具'});
      const link = page.getByRole('link',{name:'调用追踪',exact:true});
      await page.goto(base + (personal ? '/#/settings/account' : '/#/w/7/settings/traces'));
      const directory = page.locator('.cv-settings-title');
      if (personal) {
        if (width <= 760) await directory.click();
        assert.equal(await toggle.getAttribute('aria-expanded'),'false');
        assert.equal(await link.count(),0);
        await toggle.click();
        await link.click();
      }
      await page.locator('.wf-group summary .tag.err').waitFor();
      assert.equal(await page.locator('.wf-group[open]').count(),0);
      if (width <= 760) await directory.click();
      assert.equal(await toggle.getAttribute('aria-expanded'),'true');
      assert.equal(await link.getAttribute('aria-current'),'page');
      if (width <= 760) {
        await page.goBack();
        await page.locator('.settings-content').waitFor();
        // Closing the directory focuses the title one frame later, which can take the text typed below.
        await page.waitForFunction(() => document.activeElement?.matches('.cv-settings-title'));
      }
      const show = page.getByRole('button',{name:'导出日志'});
      if (role === 'member') {
        assert.equal(await show.count(),0);
      } else {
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
