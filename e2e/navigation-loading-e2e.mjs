// Build the frontend first. DIST_DIR may point to a different production build.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import { conversation, mockApi } from './conversation-fixture.mjs';

const dist = resolve(process.env.DIST_DIR ?? fileURLToPath(new URL('../frontend/dist/', import.meta.url)));
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
await readFile(resolve(dist, 'index.html'));

async function check(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 680 }, locale: 'zh-CN', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  let resume;
  let failLibrary = true;
  let meStatus = 503;
  let stallNextRead = false;
  let documentReads = 0;
  let api;
  await mockApi({ addInitScript: async () => {}, route: async (_, handler) => { api = handler; } }, { '/api/work-items': {items:[],next_cursor:null} });
  const pending = new Promise(resolve => { resume = resolve; });
  // Serve the failure over HTTP to exercise browser module caching and reload.
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (path.startsWith('/api/')) {
      const fulfill = ({ status = 200, json, body = '', contentType = 'application/json' }) => {
        res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store' }).end(json === undefined ? body : JSON.stringify(json));
      };
      if (path === '/api/auth/me' && meStatus !== 200) return fulfill({ status: meStatus, json: { detail: 'Unavailable' } });
      return api({ request: () => ({ url: () => url.href, method: () => req.method }), fulfill });
    }
    if (path === '/') documentReads++;
    const file = resolve(dist, '.' + (path === '/' ? '/index.html' : path));
    res.setHeader('Cache-Control', 'no-store');
    if (/\/(SearchView|NewConversation|Settings|Steward)-[\w-]+\.js$/.test(path)) {
      res.writeHead(503).end();
      return;
    }
    if (/\/Library-[\w-]+\.js$/.test(path)) {
      if (failLibrary) {
        await pending;
        res.writeHead(503).end();
        return;
      }
      if (stallNextRead) {
        stallNextRead = false;
        res.writeHead(200, { 'Content-Type': types['.js'] });
        res.flushHeaders(); // The old CDN connection never finishes its body.
        return;
      }
    }
    try {
      if (!file.startsWith(dist + sep)) throw Error();
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const conversationUrl = `http://127.0.0.1:${server.address().port}/#/c/${conversation.id}`;
  try {
    await page.goto(conversationUrl);
    await page.getByRole('alert').getByText('暂时无法确认登录状态').waitFor();
    assert.equal(await page.locator('input[type=password]').count(), 0);
    meStatus = 200;
    await button('重试').click();
    const composer = page.getByRole('textbox', { name: '消息内容' });
    const draft = '检查加载过程后继续编辑';
    const expectDraft = async () => {
      // The route can mount the textarea before the conversation draft is hydrated.
      await composer.waitFor();
      await page.waitForFunction(value => document.querySelector('.composer textarea')?.value === value, draft);
      assert.equal(await composer.inputValue(), draft);
    };
    await composer.fill(draft);
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '快速跳转' });
    const input = palette.getByRole('combobox');
    const close = palette.getByRole('button', { name: '关闭' });
    await input.fill('quarterly');
    await input.press('Tab');
    assert.ok(await close.evaluate(el => el === document.activeElement));
    await close.click();
    assert.ok(await composer.evaluate(el => el === document.activeElement));

    const openSearch = async () => {
      if (width > 760) return page.getByRole('toolbar', { name:'会话工具' }).getByRole('link', {name:'搜索'}).click();
      await button('会话操作').click();
      await page.getByRole('menuitem',{name:'在此会话中搜索'}).click();
    };
    await openSearch();
    const main = page.getByRole('main');
    await main.locator('.search-input').waitFor();
    const open = view => page.evaluate(v => { location.hash = '#/' + v; }, view);
    await open('new');
    await main.locator('.new-conv-title').waitFor();
    await open('settings/account');
    await main.locator('.settings-content').waitFor();
    await open('settings/steward');
    await main.locator('.settings-content').getByRole('alert').waitFor();
    await main.locator('.settings header').waitFor();
    await open('settings/account');
    await main.locator('.settings-content .route-feedback').waitFor({ state: 'detached' });
    assert.equal(documentReads, 1, 'failed subpanel does not require reloading settings');
    // The less frequent library route still exercises a slow/failed dynamic import.
    await open('library');
    await main.getByRole('status').getByText('加载中…').waitFor();
    await main.getByRole('link', { name: '返回会话列表' }).click();
    await page.locator('.conv-item').click();
    await expectDraft();
    await open('library');
    await main.getByRole('status').waitFor();
    resume();
    await main.getByRole('alert').getByText('页面加载失败').waitFor();
    failLibrary = false;
    const refresh = main.getByRole('button', { name: '刷新' });
    if (width === 1024) {
      stallNextRead = true;
      const beforeRefresh = documentReads;
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }),
        refresh.click(),
      ]);
      assert.ok(documentReads > beforeRefresh);
      assert.equal(stallNextRead, false, 'the recovery read reached the stalled server');
      // WebKit can still hold the failed module until a healthy recovery read completes.
      await main.getByRole('heading', { name: '全部文件', exact: true }).or(refresh).waitFor();
      if (await refresh.isVisible()) await refresh.click();
    } else {
      await refresh.click();
    }
    await main.getByRole('heading', { name: '全部文件', exact: true }).waitFor();
    await page.goto(conversationUrl);
    await expectDraft();

    meStatus = 401;
    await page.reload();
    await page.locator('input[type=password]').waitFor();
  } finally {
    resume();
    await page.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const width of [320, 1024]) {
      await check(browser, width);
      console.log(engine.name(), width, 'session retry, quick jump, route cancellation, refresh and draft passed');
    }
  } finally {
    await browser.close();
  }
}
