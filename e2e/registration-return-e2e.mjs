// Synthetic open registration. A saved invitation still requires manual acceptance.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
for (const [engine, width] of [[chromium, 1280], [webkit, 402]]) {
  const browser = await engine.launch();
  try {
    for (const kind of ['space', 'org']) {
      const page = await browser.newPage({ viewport: { width, height: 860 }, serviceWorkers: 'block' });
      page.setDefaultTimeout(6500);
      const secret = (kind === 'space' ? 'cvp_' : 'cvo_') + 'a'.repeat(43);
      const hash = '#/' + kind + '-join/' + secret + (kind === 'space' ? '?conv=conv_mobile' : '');
      const user = { user_id: 42, username: 'new-member', status: 'active', role: 'user', onboarding_pending: true };
      let registered = false;
      await mockApi(page, {
        '/api/auth/providers': { require_invite: false, google: false },
        ['/api/' + kind + '-invites/' + secret]: {
          organization_name: 'Example', space_name: 'Example', role: 'member', member_count: 1, max_members: 8,
          space_id: 7, organization_id: 7, expires_at: '2030-01-01T00:00:00Z',
        },
      });
      await page.route('**/api/auth/me', r => r.fulfill(registered ? { json: user } : { status: 401, json: {} }));
      await page.route('**/api/auth/register', r => {
        assert.equal(r.request().postDataJSON().invite, '');
        registered = true;
        return r.fulfill({ json: user });
      });
      await page.goto(base + '/' + hash);
      await page.locator('a[href^="#/register"]').click();
      await page.locator('input[autocomplete="new-password"]').nth(1).waitFor();
      await page.locator('input[autocomplete="username"]').fill(user.username);
      for (const input of await page.locator('input[type="password"]').all()) await input.fill('local-test-only-123');
      await page.locator('form.login-card button.primary').click();
      await page.locator('.space-join-card').waitFor();
      assert.ok(registered);
      assert.equal(new URL(page.url()).hash, hash);
      await page.close();
      console.log(engine.name(), width, kind, 'registration returned to invitation');
    }
  } finally { await browser.close(); }
}
