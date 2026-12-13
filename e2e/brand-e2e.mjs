// Check public entry points and workspace branding without signing into a real account.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:5173';
const shot = (page, name) => process.env.SHOTS_DIR && page.screenshot({path:process.env.SHOTS_DIR + '/' + name + '.png'});
for (const [engine, width] of [[webkit, 402], [chromium, 1280]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width, height:874}, locale:'zh-CN', serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    await mockApi(page, {'/api/auth/signup-invites/demo':{state:'open',uses_left:1,expires_at:'2030-01-01T00:00:00Z'}});
    await page.route('**/api/auth/me', route => route.fulfill({status:401,json:{detail:'Authentication required'}}));
    await page.goto(base);
    await page.getByRole('heading',{name:'Convault',exact:true}).waitFor();
    await page.getByText('智能会话空间',{exact:true}).waitFor();
    const icon = page.locator('.login-card .brand-mark');
    const favicon = await page.locator('link[rel="icon"]').getAttribute('href');
    assert.equal(await icon.getAttribute('src'), favicon);
    assert.ok(await icon.evaluate(async img => { await img.decode(); return img.naturalWidth > 0; }));
    assert.equal(await page.title(),'Convault');
    assert.equal(await page.locator('meta[name="apple-mobile-web-app-title"]').getAttribute('content'),'Convault');
    const manifest = await (await page.request.get(base + '/manifest.json')).json();
    assert.deepEqual([manifest.name,manifest.short_name,manifest.description], ['Convault','Convault','智能会话空间']);
    await shot(page, 'brand-login-' + width);
    await page.locator('.login-lang select').selectOption('en');
    await page.getByText('Intelligent conversation space',{exact:true}).waitFor();
    assert.equal(await page.title(),'Convault');
    await page.locator('.login-lang select').selectOption('zh');
    await page.goto(base + '/#/join/demo');
    await page.getByRole('heading',{name:'受邀注册'}).waitFor();
    assert.equal(await icon.getAttribute('src'),favicon);
    await page.getByLabel('用户名').waitFor();
    await shot(page, 'brand-join-' + width);
    await page.unroute('**/api/auth/me');
    await page.goto(base + '/#/library');
    await page.reload();
    await page.getByRole('heading',{name:'全部文件',exact:true}).waitFor();
    assert.equal(await page.title(),'Convault');
    if (width > 800) {
      await page.locator('.brand .brand-mark').waitFor();
      await page.evaluate(() => document.querySelector('.sidebar').style.width = '220px');
      const head = page.locator('.sidebar-head');
      assert.ok(await head.evaluate(el => el.scrollWidth <= el.clientWidth && el.querySelector('.brand').getBoundingClientRect().right <= el.querySelector('.sidebar-tools').getBoundingClientRect().left));
      if (process.env.SHOTS_DIR) await head.screenshot({path:process.env.SHOTS_DIR + '/brand-sidebar.png'});
    }
    console.log(engine.name(), width, 'login, language, invitation, installed title, file list passed');
  } finally { await browser.close(); }
}
