import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
for (const [engine, width] of [[chromium,1280],[webkit,402],[webkit,320]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: width === 320 ? 600 : 850 },
      isMobile: width < 500, hasTouch: width < 500, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(5500);
    const errors = [], writes = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', req => { if (req.method() !== 'GET') writes.push(req.method()); });
    await mockApi(page, {
      '/api/auth/me': { kind:'user', role:'admin', username:'demo', user_id:1, onboarding_pending:true, bot_risk_ack:false },
      '/api/conversations':list([]),
    });
    let created, connected = false;
    const secret = 'synthetic-local-fixture';
    await page.route('**/api/account/onboarding-ack', r => r.fulfill({json:{ok:true}}));
    await page.route('**/api/tokens', r => {
      if (r.request().method() === 'POST') {
        const data = r.request().postDataJSON();
        assert.ok(data.permissions.includes('execute_work'));
        created = {id:'test', name:data.name, active:true, permissions:data.permissions, conversations:[],
          created_at:new Date().toISOString(), all_but_private:true, running:{steward:false,work:0}};
        return r.fulfill({json:{...created,token:secret}});
      }
      return r.fulfill({json:list(created ? [{...created, last_mcp_success_at:connected ? new Date().toISOString() : null}] : [])});
    });
    const button = (el, name) => el.getByRole('button', {name,exact:true}).click();
    await page.goto(base + '/#/');
    const intro = page.locator('.onboard-dialog');
    await button(intro,'体验多人协作');
    const trial = page.locator('dialog.trial[open]');
    await button(trial,'模拟分工');
    await button(trial,'允许试点');
    assert.match(await trial.innerText(), /仅向试点组开放/);
    assert.ok(await trial.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    if (process.env.SHOTS_DIR) await trial.screenshot({path:process.env.SHOTS_DIR + '/demo-' + width + '.png'});
    await button(trial,'修改回答');
    await button(trial,'必须达标');
    assert.match(await trial.innerText(), /暂停发布/);
    await button(trial,'确认示例成果');
    await trial.locator('footer button').click();
    assert.deepEqual(writes, []);
    assert.equal(await intro.getByRole('checkbox').isChecked(), false);
    await button(intro,'稍后阅读');
    await page.locator('.first-steps a:visible').first().click();
    const form = page.locator('.token-form');
    await form.locator('.form-grid input').fill('Reviewer');
    await form.locator('button.btn.primary').click();
    await button(page,'我已了解风险，继续操作');
    const connect = page.locator('.bot-connect');
    await connect.waitFor();
    assert.equal(await connect.locator('code').isVisible(),false);
    for (const option of await connect.locator('option').evaluateAll(options => options.map(o => o.value))) {
      await connect.locator('select').selectOption(option);
      const text = await connect.locator('pre').innerText();
      assert.ok(text.includes('/mcp') && !text.includes(secret));
    }
    const check = page.locator('.bot-check');
    const pending = check.getByText(/暂无记录/);
    await pending.waitFor();
    connected = true;
    await button(check,'刷新自检');
    await pending.waitFor({state:'detached'});
    await check.getByText('已授权执行',{exact:true}).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.deepEqual(errors,[]);
    console.log(engine.name(),width,'first run, demo and passive connection check passed');
  } finally { await browser.close(); }
}
