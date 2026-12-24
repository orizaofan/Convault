// Run with a local Vite server. File APIs are mocked, sandbox and browser events are real.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { file, list, mockApi, prefix } from './conversation-fixture.mjs';

const app = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const html = `<!doctype html><html><head><style>button{font-size:22px}</style></head>
<body><button id="plus">0</button><script>
document.getElementById("plus").onclick = function(){ this.textContent = Number(this.textContent) + 1 };
document.body.dataset.state = "running";
fetch("https://example.invalid/asset").catch(() => document.body.dataset.network = 'blocked');
</script></body></html>`;
const text = { html, cut: html, costs: '项目,数量,单价\n场地,2,350.50\n资料,30,2.40', edit: 'revised', other: 'x,y,z\n1,2,3' };
const files = Object.fromEntries(Object.entries(text).map(([id, value]) => [id, {
  ...file, id, size_bytes: Buffer.byteLength(value), original_name: id + (['html','cut'].includes(id) ? '.html' : '.csv'),
  conversation_title: '周五工作坊',
}]));
async function check(browserType, width) {
  const browser = await browserType.launch();
  const page = await browser.newPage({ viewport: { width, height: 850 }, locale: 'zh-CN', reducedMotion: 'reduce', isMobile: width < 500, hasTouch: width < 500 });
  // Block registration only in the host. Playwright's global SW shim reads
  // navigator.serviceWorker in opaque child frames, which the sandbox denies.
  await page.addInitScript(() => {
    if (window === window.top) delete Navigator.prototype.serviceWorker;
  });
  page.setDefaultTimeout(8000);
  const outbound = [], errors = [];
  let uploads = 0, revision;
  page.on('pageerror', e => errors.push(e.message));
  await page.route('https://example.invalid/**', r => { outbound.push(r.request().url()); return r.abort(); });
  await mockApi(page, { '/api/files': list(Object.values(files).filter(f => f.id !== 'edit')) });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const [, , kind, id, operation] = path.split('/');
    const respond = json => route.fulfill({ json });
    if (kind === 'attachments' && files[id]) {
      if (operation === 'revisions') return respond({
        attachment_id: id, conversation_id: file.conversation_id, latest_attachment_id: id,
        versions: (id === 'edit' ? ['costs', 'edit'] : [id]).map((key, i) => ({
          ...files[key], attachment_id: key, version: i + 1, seq: i + 1, available: true, role: 'original',
        })),
      });
      if (operation === 'text') return route.fulfill({ body: text[id], headers: { 'X-Truncated': id === 'cut' ? '1' : '0' } });
    }
    if (path === prefix + '/upload-sessions') {
      uploads++;
      return respond({ upload_id: 'up', status: 'pending', received_bytes: 0 });
    }
    if (path === '/api/upload-sessions/up/chunks/0') return respond({ received_bytes: text.edit.length });
    if (path === '/api/upload-sessions/up/complete') return respond({ attachment: files.edit, status: 'ready' });
    if (path === prefix + '/revisions') {
      const payload = route.request().postDataJSON();
      if (!revision) {
        revision = payload;
        return route.fulfill({ status: 503, json: { detail: 'retry' } });
      }
      assert.deepEqual(payload, revision);
      return respond(payload);
    }
    return route.fallback();
  });
  const shot = async label => {
    if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/' + label + width + '.png' });
  };
  const button = name => page.getByRole('button', {name});
  const open = id => button(new RegExp('^(预览|Preview) ' + files[id].original_name + '$')).click();
  try {
    await page.goto(app + '/#/library');
    await open('html');
    const outer = page.locator('iframe.sandbox-frame');
    const inside = outer.contentFrame().frameLocator('iframe');
    const plus = inside.locator('#plus');
    await plus.click();
    assert.equal(await plus.textContent(), '0');
    assert.equal(await outer.getAttribute('sandbox'), '');
    await button(/^(沙盒运行|Run in sandbox)$/).click();
    await page.locator('.dialog-cancel').click();
    assert.equal(await outer.getAttribute('sandbox'), '');
    await button(/^(沙盒运行|Run in sandbox)$/).click();
    await page.locator('.dialog-confirm').click();
    await inside.locator('body[data-state=running][data-network=blocked]').waitFor();
    const launch = await outer.getAttribute('src');
    assert.match(launch, /html-sandbox[.]html#[0-9a-f]{32}$/);
    assert.equal(await outer.getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await outer.contentFrame().locator('iframe').getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await outer.getAttribute('referrerpolicy'), 'no-referrer');
    assert.equal(await inside.locator('body').evaluate(() => self.origin), 'null');
    await plus.click();
    assert.equal(await plus.textContent(), '1');
    await shot('html');
    await button(/^(重新运行|Restart)$/).click();
    await inside.locator('body[data-state=running]').waitFor();
    assert.notEqual(await outer.getAttribute('src'), launch);
    assert.equal(await plus.textContent(), '0');
    await button(/^(停止|Stop)$/).click();
    await plus.click();
    assert.equal(await plus.textContent(), '0');
    await button(/^(原文|Source)$/).click();
    await outer.waitFor({state:'detached'});
    await page.keyboard.press('Escape');
    await open('cut');
    await plus.waitFor();
    assert.equal(await button(/^(沙盒运行|Run in sandbox)$/).count(),0);
    await page.keyboard.press('Escape');
    await open('other');
    await page.locator('.data-table').waitFor();
    assert.equal(await button(/^(试算|Estimate)$/).count(), 0);
    await page.keyboard.press('Escape');
    await open('costs');
    await button(/^(试算|Estimate)$/).click();
    const total = page.locator('.cost-total strong');
    assert.equal(await total.innerText(), '¥773.00');
    const qty = page.locator('.cost-line input').first();
    await qty.fill('3');
    assert.equal(await total.innerText(), '¥1,123.50');
    await shot('costs');
    await button(/^(表格|Table)$/).click();
    await button(/^(试算|Estimate)$/).click();
    assert.equal(await total.innerText(), '¥1,123.50');
    await qty.fill('-1');
    assert.equal(await total.innerText(), '—');
    await button(/^(恢复原值|Reset values)$/).click();
    assert.equal(await total.innerText(), '¥773.00');
    assert.equal(await page.locator('.cost-sheet').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    const chooserPromise = page.waitForEvent('filechooser');
    await button(/^(交回修订版|Return revision)$/).click();
    await (await chooserPromise).setFiles({ name:'edit.csv', mimeType:'text/csv', buffer:Buffer.from(text.edit) });
    await page.locator('.dialog-confirm').click();
    await page.locator('.dialog-error').waitFor();
    await page.locator('.dialog-confirm').click();
    await page.locator('.text-preview-scroll').getByText('revised').waitFor();
    assert.equal(uploads, 1);
    assert.equal(revision.revises_attachment_id, 'costs');
    assert.equal(revision.attachment_id, 'edit');
    assert.deepEqual(outbound, []);
    assert.deepEqual(errors, []);
    console.log(browserType.name(),width,'passed');
  } catch (error) {
    await shot('failure');
    console.error((await page.locator('body').innerText()).slice(-420), errors);
    throw error;
  } finally { await browser.close(); }
}
for (const [browser, width] of [[chromium,1280], [webkit,390], [webkit,320]]) await check(browser,width);
