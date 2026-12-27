// Build the frontend first. The opening screen must cover every state before the workspace is styled.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import { navigationAssets } from './iphone-navigation.mjs';
import { mockApi } from './conversation-fixture.mjs';

const dist = resolve(process.env.DIST_DIR ?? fileURLToPath(new URL('../frontend/dist/', import.meta.url)));
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
let holdScript = null;
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const file = resolve(dist, '.' + (path === '/' ? '/index.html' : path));
  if (/\/index-[\w-]+\.js$/.test(path)) await holdScript;
  try {
    if (!file.startsWith(dist + sep)) throw Error();
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch();
const gate = () => { let open; const wait = new Promise(done => { open = done; }); return { wait, open }; };
try {
  for (const status of [200, 401, 503]) {
    for (const colorScheme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width: 402, height: 780 }, locale: 'zh-CN', colorScheme, serviceWorkers: 'block' });
      page.setDefaultTimeout(5000);
      const script = gate(), account = gate();
      holdScript = script.wait;
      await mockApi(page);
      await page.route('**/api/auth/me', async route => {
        await account.wait;
        return status === 200 ? route.fallback() : route.fulfill({ status, json: { detail: 'Unavailable' } });
      });
      const boot = page.locator('#boot');
      await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'commit' });
      await boot.waitFor();
      assert.equal(await page.locator('#root').evaluate(el => el.hasChildNodes()), false, 'the iOS app checks for an empty root');
      assert.equal(await boot.evaluate(el => getComputedStyle(el).backgroundColor), colorScheme === 'dark' ? 'rgb(17, 17, 19)' : 'rgb(255, 255, 255)');
      script.open();
      await page.locator('.boot-wait').waitFor({ state: 'attached' });
      assert.equal(await boot.evaluate(el => getComputedStyle(el).opacity), '1', 'the screen stays during the account check');
      assert.equal(await page.locator('meta[name=theme-color]').getAttribute('content'), colorScheme === 'dark' ? '#141416' : '#f2f2f5');
      // A slow account check must not make iOS retire the saved list at its retry deadline.
      const pending = await page.evaluate(([source, styles]) => {
        Object.defineProperty(window, 'webkit', { configurable: true,
          value: { messageHandlers: { cvNavigation: { postMessage() {} } } } });
        new Function('documentID', 'styles', 'nativeSettings', source)('opening', styles, true);
        return window.cvPhone.waitingForList('opening');
      }, navigationAssets);
      assert.equal(pending, true, 'iPhone must keep the saved list while the account is pending');
      account.open();
      const next = status === 200 ? page.locator('.layout') : status === 401 ? page.locator('input[type=password]') : page.getByRole('button', { name: '重试' });
      await next.first().waitFor();
      await boot.waitFor({ state: 'hidden' });
      await page.close();
    }
  }
  console.log('PASS  opening screen, light and dark, signed in, signed out and offline');
} finally {
  await browser.close();
  server.close();
}
