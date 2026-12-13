// Run against the local frontend. All API traffic is synthetic; no messages are sent.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi, prefix, file } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
async function paste(page, files) {
  await page.getByLabel('消息内容').evaluate((el, files) => {
    const data = new DataTransfer();
    for (const { name, tail = 0 } of files) {
      // Equal size and first 64 KiB; only the last byte distinguishes the files.
      const bytes = new Uint8Array(65537);
      bytes[65536] = tail;
      data.items.add(new File([bytes], name, { type: 'image/png' }));
    }
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, files);
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const scenario of ['batch', 'remove', 'read-error', 'failed-upload']) {
      const page = await browser.newPage({ locale: 'zh-CN', serviceWorkers: 'block' });
      page.setDefaultTimeout(8000);
      await mockApi(page);
      const uploads = [];
      const sessions = new Map();
      await page.route('**' + prefix + '/upload-sessions', route => {
        const data = route.request().postDataJSON();
        uploads.push(data.filename);
        if (scenario === 'failed-upload' && uploads.length === 1) {
          return route.fulfill({ status: 400, json: { detail: 'Test upload failed' } });
        }
        const id = 'paste-' + uploads.length;
        sessions.set(id, data);
        return route.fulfill({ json: { upload_id: id, status: 'ready', received_bytes: data.size_bytes, declared_size_bytes: data.size_bytes } });
      });
      await page.route('**/api/upload-sessions/*/complete', route => {
        const id = new URL(route.request().url()).pathname.split('/').at(-2);
        const data = sessions.get(id);
        return route.fulfill({ json: { attachment: { ...file, id, message_id: null, original_name: data.filename, size_bytes: data.size_bytes } } });
      });
      await page.goto(base + '/#/c/conv_mobile');
      await page.getByLabel('消息内容').waitFor();
      if (scenario === 'batch') {
        await paste(page, [{ name: 'original.png' }, { name: 'duplicate.png' }, { name: 'different.png', tail: 1 }]);
        await page.waitForFunction(() => document.querySelectorAll('.pending.done').length === 2);
        assert.deepEqual(uploads, ['original.png', 'different.png']);
        assert.equal(await page.locator('.pending').count(), 2);
      } else {
        await paste(page, [{ name: 'original.png' }]);
        await page.locator(scenario === 'failed-upload' ? '.pending.error' : '.pending.done').waitFor();
        if (scenario === 'remove') {
          await page.evaluate(() => {
            const read = Blob.prototype.arrayBuffer;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.releasePasteRead = () => { Blob.prototype.arrayBuffer = read; release(); };
            Blob.prototype.arrayBuffer = async function () { await gate; return read.call(this); };
          });
          await paste(page, [{ name: 'removed.png', tail: 1 }]);
          await page.getByLabel('移除 removed.png').click();
          await page.evaluate(() => window.releasePasteRead());
          await page.waitForTimeout(300);
          assert.deepEqual(uploads, ['original.png'], 'Removed file must not start uploading after comparison');
          assert.equal(await page.locator('.pending').count(), 1);
        } else {
          if (scenario === 'read-error') {
            await page.evaluate(() => { Blob.prototype.arrayBuffer = async () => { throw new Error('Test read failure'); }; });
          }
          await paste(page, [{ name: 'retained.png' }]);
          await page.locator('.pending.done').filter({ hasText: 'retained.png' }).waitFor();
          assert.deepEqual(uploads, ['original.png', 'retained.png'], 'Unverified or failed files must not suppress a paste');
          assert.equal(await page.locator('.pending').count(), 2);
        }
      }
      await page.close();
      console.log(engine.name(), scenario, 'passed');
    }
  } finally {
    await browser.close();
  }
}
