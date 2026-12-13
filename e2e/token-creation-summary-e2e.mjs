// BASE_URL=http://127.0.0.1:5173 node e2e/token-creation-summary-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      const zh = locale === 'zh-CN';
      const page = await browser.newPage({ viewport: { width: 320, height: 650 }, isMobile: true, hasTouch: true, locale, serviceWorkers: 'block' });
      await mockApi(page, { '/api/conversations': list([{ ...conversation, title: 'Review' }]) });
      await page.goto(base + '/#/settings/tokens');
      await page.locator('.settings-page-head .btn.primary').press('Enter');
      const form = page.locator('.token-form');
      const summary = form.locator('.token-summary');
      const scope = summary.locator('dd').nth(1);
      const save = form.locator('button.btn.primary');
      await form.locator('.form-grid input').fill('Review');
      await form.locator('.form-grid select').selectOption('90');
      assert.equal(await summary.locator('.token-grant-list li').count(), 2);
      assert.match(await scope.innerText(), zh ? /私密的除外/ : /except private/);
      assert.match(await form.locator('#token-scope-note').innerText(), zh ? /单独授权/ : /one by one/);

      const radios = form.getByRole('radio');
      await radios.first().focus();
      await page.keyboard.press('ArrowDown');
      assert.ok(await radios.last().isChecked());
      assert.ok(await save.isDisabled());
      await form.getByRole('button', { name: zh ? '执行端' : 'Executor', exact: true }).press('Enter');
      assert.ok(await save.isEnabled());
      assert.match(await scope.innerText(), zh ? /指派给它/ : /assigned to it/);
      assert.doesNotMatch(await scope.innerText(), zh ? /它创建的/ : /it creates/);
      await form.locator('.perm-details > summary').press('Enter');
      const create = form.getByRole('checkbox', { name: zh ? /^创建会话/ : /^Create conversations/ });
      await create.press('Space');
      assert.ok(await create.isChecked());
      assert.match(await scope.innerText(), zh ? /它创建的/ : /it creates/);
      assert.match(await scope.innerText(), zh ? /指派给它/ : /assigned to it/);
      assert.equal(await summary.locator('.token-grant-list li').count(), 5);
      await form.locator('.picker-list input').first().press('Space');
      assert.match(await scope.innerText(), zh ? /1 个选中的会话/ : /1 selected conversation/);
      assert.match(await summary.locator('dd').last().innerText(), zh ? /90 天后到期/ : /Expires in 90 days/);
      assert.ok(await summary.evaluate(el => el.scrollWidth === el.clientWidth));
      assert.ok(await summary.locator('li').evaluateAll(items => items.every(el => el.getBoundingClientRect().right <= innerWidth)));
      await page.close();
      console.log('PASS', engine.name(), locale, 'broad, selected, assigned and self-created scope; keyboard permission changes');
    }
  } finally {
    await browser.close();
  }
}
