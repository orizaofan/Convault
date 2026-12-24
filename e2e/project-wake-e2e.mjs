import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { conversation, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
const task = {
  work_item_id:'wi_wake', title:'Review', status:'pending', conversation_id:conversation.id,
  created_at:message.created_at, updated_at:message.created_at, phase:{code:'waiting_executor'},
  executor:{name:'Bot',token_id:'tok_1',has_webhook:true},
};
for (const [engine,width] of [[webkit,402],[chromium,1280]]) {
  const browser = await engine.launch();
  try {
    for (const role of ['owner','admin','member','viewer']) {
      const page = await browser.newPage({viewport:{width,height:874},locale:'zh-CN',serviceWorkers:'block'});
      page.setDefaultTimeout(5000);
      const space = {id:7,name:'项目',role,status:'active'};
      await mockApi(page,{
        '/api/conversations':list([{...conversation,private:true}]), [prefix]:{...conversation,private:true},
        '/api/spaces':list([space]), '/api/spaces/7':space,
        [prefix + '/work-items']:list([task]),
        '/api/work-items/wi_wake/traces':list([]), '/api/work-items/wi_wake':{
          work_item:task, instructions:[], questions:[], results:[], materials:[],
          next_actions:[], not_yet_incorporated_seqs:[], runs:[],
        },
      });
      await page.goto(base + '/#/w/7/c/' + conversation.id + '/w/wi_wake');
      await page.locator('.work-title-row').getByText(task.title,{exact:true}).waitFor();
      await page.locator('.progress-trigger').click();
      const next = await page.locator('.work-next').innerText();
      assert.match(next, /是否接单由持有者决定/);
      assert.doesNotMatch(next, /连接后开始|已通过 Webhook 唤醒|下次轮询时开始/);
      assert.equal(await page.getByRole('button',{name:'立即唤醒'}).count(), role === 'owner' ? 1 : 0);
      if (role === 'owner') {
        let calls = 0;
        await page.route('**/api/tokens/tok_1/wake*', async route => {
          calls++;
          await new Promise(resolve => setTimeout(resolve, 200));
          await route.fulfill({json:{ok:true, status:200, retry_after:2}});
        });
        const wake = page.getByRole('button',{name:'立即唤醒'});
        await wake.evaluate(b => { b.click(); b.click(); });
        await page.getByRole('button',{name:'唤醒中…',disabled:true}).waitFor();
        const waiting = page.getByRole('button',{name:/已提交 · [12]s/,disabled:true});
        await waiting.waitFor();
        await waiting.evaluate(b => b.click());
        await wake.waitFor();
        assert.equal(calls, 1);
      }
      await page.goto(base + '/#/w/7/c/' + conversation.id);
      await page.getByText('此会话原标为私密。已加入本空间的智能体可读取会话和附件。').waitFor();
      assert.equal(await page.locator('.conv-private, .private-mark').count(), 0);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.close();
    }
    console.log(engine.name(),width,'wake roles passed');
  } finally { await browser.close(); }
}
