// BASE_URL=http://127.0.0.1:5173 node e2e/help-config-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';
import { openHelpTopics } from './ui-helpers.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const publicBase = 'https://downloads.example.test/tenant';
const mcp = 'https://agents.example.test/tenant/custom-endpoint';

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const [locale, guide, retry, full, copy] of [
      ['zh-CN', '客户端配置指南 ↗', '重试', '完整阅读', '复制'],
      ['en-US', 'Client setup guide ↗', 'Retry', 'Open full guide', 'Copy'],
    ]) {
      const page = await browser.newPage({ locale, serviceWorkers: 'block' });
      page.setDefaultTimeout(6000);
      try {
        await mockApi(page);
        await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: async text => { window.testClipboard = text; } },
        }));
        let attempts = 0, failInitialRequest;
        const pending = new Promise(resolve => { failInitialRequest = resolve; });
        await page.route('**/api/config', async route => {
          attempts++;
          if (attempts === 1) {
            await pending;
            await route.fulfill({ status: 503, json: { detail: 'Unavailable' } });
          } else if (attempts === 2) {
            // A public download site alone cannot identify a separately hosted MCP endpoint.
            await route.fulfill({ json: { public_base_url: publicBase } });
          } else {
            await route.fulfill({ json: { public_base_url: publicBase, mcp_url: mcp } });
          }
        });
        await page.goto(base + '/#/settings/tokens');
        await page.getByRole('button', { name: guide }).click();
        const drawer = page.locator('dialog.help-drawer');
        await drawer.getByRole('status').waitFor();
        assert.equal(await drawer.getByRole('button', { name: copy, exact: true }).count(), 0);
        failInitialRequest();
        await drawer.getByRole('alert').waitFor();
        assert.equal(await drawer.locator('pre').count(), 0);
        const incomplete = page.waitForResponse(response => new URL(response.url()).pathname === '/api/config' && response.ok());
        await drawer.getByRole('button', { name: retry }).click();
        await incomplete;
        await drawer.getByRole('alert').waitFor();
        assert.equal(await drawer.locator('pre').count(), 0);
        await drawer.getByRole('link', { name: full }).click();
        const article = page.locator('.help-view .help-article');
        await article.getByRole('alert').waitFor();
        const topics = page.locator('.help-nav');
        await openHelpTopics(page);
        await topics.locator('a[href="#/help/executor-runner"]').click();
        const setup = article.locator('[data-help-section="setup"]');
        await setup.getByRole('alert').waitFor();
        const partial = await setup.locator('pre code').allTextContents();
        assert.ok(partial.some(code => code.includes(publicBase + '/agent/convault_workspace.py')));
        assert.ok(partial.some(code => code.includes(' plan --instances')));
        assert.ok(partial.every(code => !code.includes('--token-file')));
        await setup.getByRole('button', { name: retry }).click();
        await setup.locator('pre code').filter({ hasText: '--url ' + mcp }).waitFor();
        await openHelpTopics(page);
        await topics.locator('a[href="#/help/mcp"]').click();
        const endpoint = article.locator('[data-help-section="endpoint"] .help-code-wrap').first();
        await endpoint.getByRole('button', { name: copy, exact: true }).click();
        assert.equal(await page.evaluate(() => window.testClipboard), mcp);
        assert.equal(await article.locator('pre code').count(), 3);
        const clientCommands = await article.locator('pre code').allTextContents();
        assert.ok(clientCommands.every(s => s.includes(mcp)));
        assert.equal(attempts, 3);
        console.log('PASS', engine.name(), locale, 'loading, failed/incomplete config, recovery and configured commands');
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}
