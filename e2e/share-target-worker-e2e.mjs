// Run with node e2e/share-target-worker-e2e.mjs. Only the local test origin receives requests.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium, webkit } from 'playwright';

const worker = await readFile(new URL('../frontend/public/sw.js', import.meta.url));
const server = createServer((req, res) => {
  if (req.url === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(worker);
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>Share target</title>');
  }
});

async function openShare(context, base, text) {
  const page = await context.newPage();
  await page.goto(base);
  await page.evaluate(() => navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready));
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.evaluate(text => {
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = '/share-target';
    form.enctype = 'multipart/form-data';
    const note = document.createElement('input');
    note.name = 'text';
    note.value = text;
    const files = document.createElement('input');
    files.type = 'file';
    files.name = 'files';
    const dt = new DataTransfer();
    dt.items.add(new File([text], text + '.txt'));
    files.files = dt.files;
    form.append(note, files);
    document.body.append(form);
    form.submit();
  }, text);
  await page.waitForURL(url => url.hash.startsWith('#/share'));
  return page;
}

async function consume(page, legacy = false) {
  return page.evaluate(async legacy => {
    const channel = new MessageChannel();
    const shareId = new URLSearchParams(location.hash.split('?')[1]).get('share_id');
    const reply = new Promise(resolve => { channel.port1.onmessage = e => resolve(e.data.share); });
    navigator.serviceWorker.controller.postMessage(legacy ? { type: 'CONSUME_SHARE' } : { type: 'CONSUME_SHARE', shareId }, [channel.port2]);
    const share = await reply;
    return share && [share.text, share.files[0].name, await share.files[0].text()];
  }, legacy);
}

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
try {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      const context = await browser.newContext();
      const first = await openShare(context, base, 'first');
      const second = await openShare(context, base, 'second');
      await first.reload(); // A sign-in or reload can delay reading the first submission.
      assert.deepEqual(await consume(second, true), ['second', 'second.txt', 'second']);
      assert.deepEqual(await consume(first), ['first', 'first.txt', 'first']);
      assert.equal(await consume(first), null);
      const third = await openShare(context, base, 'third');
      const fourth = await openShare(context, base, 'fourth');
      await third.evaluate(() => navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_SHARE' }));
      // Messages from the same client arrive in order. Its reply confirms the clear has run.
      assert.equal(await consume(third), null);
      assert.equal(await consume(fourth), null);
      console.log('PASS', engine.name(), 'independent shares, reload, single consumption, and clearing pending shares');
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
}
