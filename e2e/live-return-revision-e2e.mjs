// Disposable local instance only. Actual upload, message, version and download endpoints.
import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
const { BASE_URL: base, ADMIN_PASSWORD: password } = process.env;
assert(password && ['localhost','127.0.0.1'].includes(new URL(base).hostname));
for (const [engine, width] of [[chromium,1280],[webkit,390]]) {
  const browser = await engine.launch();
  const phone = width < 600;
  const page = await browser.newPage({locale:'zh-CN', serviceWorkers:'block', isMobile:phone, hasTouch:phone, viewport:{width,height:830}});
  const button = name => page.getByRole('button', {name, exact:true});
  page.setDefaultTimeout(9000);
  let headers, cid;
  try {
    await page.goto(base);
    await page.locator('input[autocomplete=username]').fill('admin');
    await page.getByLabel('密码').fill(password);
    await button('登录').click();
    await page.locator('.sidebar').waitFor({state:'attached'});
    headers = { 'X-CSRF-Token': (await page.context().cookies(base)).find(c => c.name.endsWith('cv_csrf')).value };
    async function post(path, data) {
      const r = await page.request.post(base + '/api/' + path, {headers, data});
      assert(r.ok(), path + ' ' + r.status());
      return r.json();
    }
    cid = (await post('conversations', {title:'Workshop ' + randomUUID()})).id;
    const path = 'conversations/' + cid;
    const first = Buffer.from('项目,数量,单价\n打印,4,1.25\n');
    const second = Buffer.from('项目,数量,单价\n打印,8,1.25\n');
    const old = await post(path + '/uploads?filename=budget.csv', first);
    await post(path + '/messages', {text:'资料', attachment_ids:[old.id]});
    const examples = [];
    for (const name of ['workshop.html', 'workshop.csv']) {
      const data = await readFile(new URL('../docs/examples/' + name, import.meta.url));
      examples.push((await post(path + '/uploads?filename=' + name, data)).id);
    }
    await post(path + '/messages', {text:'工作坊', attachment_ids:examples});
    await page.goto(base + '/#/c/' + cid);
    await button('预览 workshop.html').first().click();
    await button('沙盒运行').click();
    await page.locator('.dialog-confirm').click();
    const app = page.frameLocator('iframe.sandbox-frame').frameLocator('iframe');
    await app.locator('#people').evaluate(el => {
      el.value = '12';
      el.dispatchEvent(new Event('input', {bubbles:true}));
    });
    assert.equal(await app.locator('#slot').innerText(), '4 分钟');
    if (process.env.SHOTS) await page.screenshot({path:process.env.SHOTS + '/workshop-' + width + '.png'});
    await button('停止').click();
    await button('关闭预览').click();
    await button('预览 workshop.csv').first().click();
    await button('试算').click();
    const total = page.locator('.cost-total strong');
    assert.equal(await total.innerText(),'¥1,593.00');
    for (const index of [2,4]) await page.locator('.cost-line input').nth(index).fill('30');
    assert.equal(await total.innerText(),'¥1,776.00');
    await total.click();
    if (process.env.SHOTS) await page.screenshot({path:process.env.SHOTS + '/budget-' + width + '.png'});
    await button('关闭预览').click();
    await button('预览 budget.csv').first().click();
    await button('试算').click();
    assert.equal(await page.locator('.cost-total strong').innerText(), '¥5.00');
    const chooser = page.waitForEvent('filechooser');
    await button('交回修订版').click();
    await (await chooser).setFiles({name:'updated.csv', mimeType:'text/csv', buffer:second});
    const result = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/revisions'));
    await button('发送修订版').click();
    const response = await result;
    assert.equal(response.status(),201,await response.text());
    const {attachment_id:id} = await response.json();
    const family = await (await page.request.get(base + '/api/attachments/' + id + '/revisions')).json();
    assert.deepEqual(family.versions.map(v => v.attachment_id),[old.id,id]);
    assert.equal(family.versions[1].revises_attachment_id,old.id);
    for (const [key, bytes] of [[old.id,first],[id,second]]) {
      assert.deepEqual(await (await page.request.get(base + '/api/attachments/' + key + '/content')).body(),bytes);
    }
    await page.reload();
    await button('预览 updated.csv').first().waitFor();
    assert.equal(await page.locator('.msg-deleted').count(), 0);
    await button('预览 updated.csv').first().click();
    await button('试算').click();
    assert.equal(await page.locator('.cost-total strong').innerText(),'¥10.00');
    console.log(engine.name(),width,'return, version family, original bytes, refresh and estimate passed');
    await button('关闭预览').click();

    // Drop acknowledgements only after the real backend has accepted the requests.
    // Reload, return a different same-size edit, then retry the first edit.
    const pending = Buffer.from('项目,数量,单价\n打印,7,1.25\n');
    const changed = Buffer.from('项目,数量,单价\n打印,9,1.25\n');
    const requests = [], offsets = [];
    let lookups = 0, accepted;
    await page.route('**/api/upload-sessions/**', async route => {
      const req = route.request();
      if (req.method() === 'GET') lookups++;
      if (req.method() === 'PUT') {
        offsets.push(Number(new URL(req.url()).pathname.split('/').pop()));
        if (offsets.length === 1) {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          return route.fulfill({status:200, contentType:'application/json', body:'{"received_bytes":'});
        }
      }
      return route.continue();
    });
    await page.route('**/api/' + path + '/revisions', async route => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) {
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        accepted = await response.json();
        return route.abort('connectionreset');
      }
      return route.continue();
    });
    async function sendCopy(buffer) {
      await button('预览 budget.csv').first().click();
      const pick = page.waitForEvent('filechooser');
      await button('交回修订版').click();
      await (await pick).setFiles({name:'copy.csv', mimeType:'text/csv', buffer});
      await button('发送修订版').click();
    }
    await sendCopy(pending);
    await page.locator('.dialog-error').waitFor();
    assert.ok(accepted && lookups === 1);
    assert.deepEqual(offsets, [0]);
    for (const [bytes, expected] of [[changed,201],[pending,200]]) {
      await page.reload();
      const reply = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/revisions'));
      await sendCopy(bytes);
      const r = await reply;
      assert.equal(r.status(), expected);
      await page.locator('.dialog-confirm').waitFor({state:'detached'});
      const revision = await r.json();
      if (expected === 200) assert.equal(revision.attachment_id, accepted.attachment_id);
      const download = await page.request.get(base + '/api/attachments/' + revision.attachment_id + '/content');
      assert.deepEqual(await download.body(), bytes);
    }
    assert.notEqual(requests[0].client_message_id, requests[1].client_message_id);
    assert.deepEqual(requests[0], requests[2]);
    assert.deepEqual(offsets, [0, 0]);
    const after = await page.request.get(base + '/api/attachments/' + old.id + '/revisions');
    assert.equal((await after.json()).versions.length, 4);
    assert.ok((await page.request.delete(base + '/api/attachments/' + id,{headers})).ok());
    await page.reload();
    await page.locator('.msg-deleted', {hasText:'附件已删除'}).waitFor();
    assert.equal(await page.locator('.msg-deleted').count(), 1);
    console.log(engine.name(),width,'truncated chunk, lost receipt, same-name edits and real deletion passed');
  } catch (e) {
    console.error((await page.locator('body').innerText()).slice(-520));
    throw e;
  } finally {
    if (cid) await page.request.delete(base + '/api/conversations/' + cid, {headers});
    await browser.close();
  }
}
