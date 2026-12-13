// Start the frontend locally, then run BASE_URL=http://127.0.0.1:5173 node preview-layout-e2e.mjs.
// Set PREVIEW_BROWSER=firefox to run the desktop Firefox matrix.
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright';
import { file, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const zip = { ...file, id: 'zip', preview: 'archive', original_name: 'reports.zip', text_preview: false };
const pdf = { ...file, id: 'pdf', preview: 'pdf', original_name: 'report.pdf', text_preview: false };
const entry = { path: 'report.pdf', display_path: 'report.pdf', size_bytes: 2048, previewable: true, preview_kind: 'pdf' };

async function mockFiles(page) {
  await mockApi(page);
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/files') return route.fulfill({ json: list([zip, pdf]) });
    const [, , resource, id, ...parts] = url.pathname.split('/');
    if (resource !== 'attachments') return route.fallback();
    const action = parts.join('/');
    if (action === 'revisions') {
      const attachment = id === zip.id ? zip : pdf;
      return route.fulfill({ json: {
        linked: false, latest_attachment_id: id,
        versions: [{ ...attachment, attachment_id: id, version: 1, seq: 1, role: 'original', available: true }],
      } });
    }
    if (action === 'archive') return route.fulfill({ json: {
      entries: [entry, { ...entry, path: 'appendix.pdf', display_path: 'appendix.pdf' }], total_entries: 2, total_uncompressed_bytes: 4096,
    } });
    if (action === 'pdf' || action === 'archive/pdf') return route.fulfill({ json: { page_count: 12 } });
    if (action.includes('pdf/pages/')) {
      const width = url.searchParams.get('dpi') === '220' ? 1150 : 784;
      return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="1400"/>` });
    }
    if (action === 'archive/download') return route.fulfill({ contentType: 'application/pdf', body: '%PDF-1.4' });
    return route.fallback();
  });
}

async function visibleToPointer(control) {
  // Resolve the locator again if an async entry replaces it. No scrolling or other assistance.
  const until = Date.now() + 2500;
  do {
    const reachable = await control.evaluate(async el => {
      for (let i = 0; i < 2; i++) {
        await new Promise(requestAnimationFrame);
        const { left, top, width, height } = el.getBoundingClientRect();
        if (!el.isConnected || !width || !height) return false;
        const points = [[.1, .5], [.5, .5], [.9, .5], [.5, .1], [.5, .9]];
        if (!points.every(([x, y]) => el.contains(document.elementFromPoint(left + x * width, top + y * height)))) return false;
      }
      return true;
    });
    if (reachable) return;
  } while (Date.now() < until);
  assert.fail(`clipped or covered: ${control}`);
}

function waitForArchivePage(page, path) {
  return page.waitForFunction(path => {
    const image = document.querySelector('.archive-img');
    return image?.complete && image.naturalWidth > 0 && image.currentSrc === image.src &&
      new URL(image.currentSrc).searchParams.get('path') === path;
  }, path);
}

async function verifyLayout(page) {
  await mockFiles(page);
  await page.goto(base + '/#/settings/tokens');
  await page.locator('.settings-page-head .btn.primary').click();
  const name = page.locator('.form-grid input');
  await name.fill('Quarterly reports');
  assert.ok(await name.evaluate(el => el.clientWidth >= 160), 'the token name should have room for editable text');
  const cancel = page.locator('.token-form').getByRole('button', { name: /^(取消|Cancel)$/ });
  // Safari's default keyboard mode uses Option+Tab to include buttons.
  const tab = page.context().browser().browserType().name() === 'webkit' ? 'Alt+Tab' : 'Tab';
  for (let n = 0; n < 30 && !await cancel.evaluate(el => el === document.activeElement); n++) await page.keyboard.press(tab);
  assert.ok(await cancel.evaluate(el => el === document.activeElement), 'the bottom action should be reachable from the name field');
  await visibleToPointer(cancel);

  await page.goto(base + '/#/library');
  await page.getByRole('button', { name: /^(预览|Preview) reports\.zip$/ }).click();
  const first = page.locator('.archive-row').first();
  await first.focus();
  await first.press('Enter');
  await page.locator('.archive-pane-title').waitFor();
  const back = page.locator('.archive-back-btn');
  if (await back.isVisible()) assert.ok(await back.evaluate(el => el === document.activeElement));
  else {
    await first.press('ArrowDown');
    await waitForArchivePage(page, 'appendix.pdf');
    await page.keyboard.press('ArrowUp');
  }
  await waitForArchivePage(page, 'report.pdf');
  const next = page.locator('.archive-pdf-pager').getByRole('button', { name: /^(下一页|Next)$/ });
  await next.waitFor();
  await next.focus();
  await visibleToPointer(next);
  await next.click();
  await page.waitForFunction(() => document.querySelector('.archive-img')?.src.includes('/pages/2?'));
  const download = page.getByRole('link', { name: /^(下载此文件|Download file)$/ });
  await download.focus();
  await visibleToPointer(download);
  await download.press('ArrowDown');
  await download.press('ArrowRight');
  assert.equal(await page.locator('.archive-pane-title').textContent(), 'report.pdf');
  const [saved] = await Promise.all([page.waitForEvent('download'), download.click()]);
  assert.equal(saved.suggestedFilename(), 'report.pdf');
  const archiveDoc = page.locator('.archive-img-wrap');
  await archiveDoc.focus();
  const picture = page.locator('.archive-img');
  await page.waitForFunction(() => document.querySelector('.archive-img')?.naturalWidth > 0);
  assert.ok((await picture.boundingBox()).height >= 40, 'a short window should still show the selected PDF');
  await visibleToPointer(picture);
  await page.locator('.archive-pane-head button[aria-pressed]').click();
  await archiveDoc.press('ArrowDown');
  await page.waitForFunction(() => document.querySelector('.archive-img-wrap')?.scrollTop > 0);
  if (await back.isVisible()) {
    await back.click();
    assert.ok(await first.evaluate(el => el === document.activeElement));
  }
  await page.locator('.viewer-step').last().click();
  const image = page.locator('.pdf-page-img');
  await page.waitForFunction(() => document.querySelector('.pdf-page-img')?.naturalWidth > 0);
  const fit = await image.boundingBox();
  for (const [label, expected] of [['100%', 1150], ['150%', 1725]]) {
    await page.getByRole('button', { name: label, exact: true }).click();
    await page.waitForFunction(w => Math.abs(document.querySelector('.pdf-page-img')?.getBoundingClientRect().width - w) < 1, expected);
    assert.ok(expected > fit.width);
    const edgesReachable = await image.evaluate(el => {
      const scroller = el.closest('.pdf-scroll');
      scroller.scrollLeft = 0;
      const visibleLeft = el.getBoundingClientRect().left >= scroller.getBoundingClientRect().left - 1;
      scroller.scrollLeft = scroller.scrollWidth;
      return visibleLeft && el.getBoundingClientRect().right <= scroller.getBoundingClientRect().right + 1;
    });
    assert.ok(edgesReachable, `both edges of the PDF should be readable at ${label}`);
  }
  await page.getByRole('button', { name: /^(适应宽度|Fit width)$/ }).click();
  await page.waitForFunction(w => Math.abs(document.querySelector('.pdf-page-img')?.getBoundingClientRect().width - w) < 1, fit.width);
}

async function pdfRecovery(page) {
  const number = page.locator('.pdf-jump input');
  let fail = true;
  await page.route('**/api/attachments/pdf/pdf/pages/4?*', route => fail ? route.abort() : route.fallback());
  await number.fill('4');
  await number.press('Enter');
  const error = page.locator('.pdf-scroll [role=alert]');
  await error.waitFor();
  assert.ok(await error.evaluate(el => getComputedStyle(el).color === getComputedStyle(el.closest('.pdf-preview')).color),
    'render errors should use the text color of the document surface');
  fail = false;
  await error.getByRole('button', { name: /^(重试|Retry)$/ }).click();
  await page.waitForFunction(() => document.querySelector('.pdf-page-img')?.naturalWidth > 0);
  assert.equal(await number.inputValue(), '4', 'Retry should render the failed page');
  await page.getByRole('button', { name: '150%', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.pdf-page-img')?.clientWidth === 1725);
  const doc = page.locator('.pdf-scroll');
  await doc.press('ArrowRight');
  await page.waitForFunction(() => document.querySelector('.pdf-scroll')?.scrollLeft > 0);
  assert.equal(await number.inputValue(), '4', 'horizontal panning should keep the page');
  await doc.press('PageDown');
  assert.equal(await number.inputValue(), '5');
}

for (const engine of process.env.PREVIEW_BROWSER === 'firefox' ? [firefox] : [webkit, chromium]) {
  const browser = await engine.launch(engine === firefox ? { firefoxUserPrefs: { 'network.proxy.type': 0 } } : {});
  try {
    for (const [width, height, locale = 'zh-CN'] of [[320, 320], [320, 568], [320, 568, 'en-US'], [390, 844], [844, 300], [844, 390], [768, 1024], [1024, 768], [1280, 800], [2560, 650]]) {
      const touch = width < 1200 && engine !== firefox;
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch,
        locale, colorScheme: width === 2560 ? 'dark' : 'light', reducedMotion: 'reduce', serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        await verifyLayout(page);
        await pdfRecovery(page);
        console.log('PASS', engine.name(), width, height, locale);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}
