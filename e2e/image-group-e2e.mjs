// Pictures sent in one message: folded cards that open into one block in the conversation, one strip to swipe in the viewer. Synthetic data.
// SHOTS=/some/dir saves screenshots.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, file, message, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const shots = process.env.SHOTS;
const shapes = [[1200, 800], [800, 1200], [1000, 1000], [1600, 700], [700, 1300]];
const picture = (group, i) => {
  const [w, h] = shapes[i % shapes.length];
  return { ...file, id: `g${group}p${i}`, original_name: `照片 ${group}-${i + 1}.png`, detected_mime: 'image/png', mime: 'image/png',
    preview: 'image', previewable_image: true, text_preview: false, kind: 'image', image_width: w, image_height: h,
    sha256: (group * 100 + i).toString(16).padStart(64, '0') };
};
const counts = [5, 2, 3, 4, 7, 8, 12, 1];
const groups = counts.map((n, g) => Array.from({ length: n }, (_, i) => picture(g, i)));
const doc = { ...file, id: 'doc', original_name: '说明.txt' };
const rows = groups.map((attachments, g) => ({
  ...message, id: 'm' + g, seq: g + 1, text: g ? '' : '活动现场的照片', attachments: g ? attachments : [...attachments.slice(0, 2), doc, ...attachments.slice(2)],
  source: { kind: 'web', author_user_id: g % 2 ? 1 : 2, author_name: g % 2 ? '我' : '小林' },
}));
const conv = { ...conversation, title: '活动照片', message_count: rows.length, last_seq: rows.length };
const routes = conversationResponses(conv, rows, groups.flat());
for (const a of [...groups.flat(), doc]) routes[`/api/attachments/${a.id}/revisions`] = {
  linked: false, latest_attachment_id: a.id,
  versions: [{ ...a, attachment_id: a.id, version: 1, available: true, role: 'original', seq: 1 }],
};

async function drag(page, dx, { startX, release = true, y = 330 } = {}) {
  await page.evaluate(([dx, startX, release, y]) => {
    const x = startX ?? innerWidth / 2;
    const el = document.elementFromPoint(x, y);
    const emit = (type, px, live, at) => {
      const t = { identifier: 1, clientX: x + px, clientY: y };
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { touches: { value: live ? [t] : [] }, changedTouches: { value: [t] }, timeStamp: { value: at } });
      el.dispatchEvent(event);
    };
    emit('touchstart', 0, true, 1000);
    emit('touchmove', dx / 2, true, 1040);
    emit('touchmove', dx, true, 1080);
    window.finishDrag = () => emit('touchend', dx, false, 1100);
    if (release) window.finishDrag();
  }, [dx, startX, release, y]);
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const [width, height] of [[402, 874], [320, 568], [1280, 800]]) {
      const phone = width < 761;
      const page = await browser.newPage({ viewport: { width, height }, locale: 'zh-CN', isMobile: phone, hasTouch: phone,
        serviceWorkers: 'block', reducedMotion: 'no-preference', deviceScaleFactor: shots ? 2 : 1 });
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await mockApi(page, routes);
      const png = await page.evaluate(shapes => shapes.map(([w, h], i) => {
        const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
        const ctx = canvas.getContext('2d');
        const sky = ctx.createLinearGradient(0, 0, 0, h);
        sky.addColorStop(0, ['#fcd9b6', '#bfdbfe', '#c7d2fe', '#fde68a', '#bbf7d0'][i]);
        sky.addColorStop(1, ['#f97373', '#60a5fa', '#7c6cf0', '#f59e0b', '#34a37a'][i]);
        ctx.fillStyle = sky;
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = '#ffffffcc';
        ctx.beginPath(); ctx.arc(w * .7, h * .3, Math.min(w, h) * .12, 0, 7); ctx.fill();
        for (const [k, c] of [[.62, '#0f172a55'], [.75, '#0f172a99']]) {
          ctx.fillStyle = c;
          ctx.beginPath(); ctx.moveTo(0, h);
          for (let x = 0; x <= w; x += 10) ctx.lineTo(x, h * k + Math.sin(x / w * 7 + k * 20 + i) * h * .07);
          ctx.lineTo(w, h); ctx.fill();
        }
        return canvas.toDataURL().split(',')[1];
      }), shapes);
      await page.route(/\/api\/attachments\/g\dp\d+\/(view|thumbnail|content)/, route => {
        const i = Number(route.request().url().match(/g\dp(\d+)/)[1]);
        return route.fulfill({ contentType: 'image/png', body: Buffer.from(png[i % shapes.length], 'base64') });
      });
      await page.goto(base + '/#/c/' + conv.id);
      await page.locator('#msg-1 .album').waitFor();
      const shot = async name => { if (shots) await page.screenshot({ path: `${shots}/${name}-${width}.png` }); };

      // Groups start folded: at most three cards show, inside the screen, above a button that counts them all.
      const folded = await page.locator('.album').evaluateAll(all => all.map(el => {
        const cards = [...el.querySelectorAll('.thumb-wrap')].filter(c => getComputedStyle(c).opacity !== '0').map(c => c.getBoundingClientRect());
        return { cards: cards.length, label: el.querySelector('.album-pocket').textContent,
          inside: cards.every(c => c.left >= 0 && c.right <= innerWidth) };
      }));
      assert.deepEqual(folded.map(f => [f.cards, f.label]), counts.filter(n => n > 1).map(n => [Math.min(n, 3), n + ' 张图片']));
      assert.ok(folded.every(f => f.inside), JSON.stringify(folded));
      if (shots) { await page.locator('#msg-3').scrollIntoViewIfNeeded(); await page.waitForTimeout(300); await shot('folded'); }
      const pocket = page.locator('#msg-1 .album-pocket');
      const fourth = page.locator('#att-g0p3 .thumb');
      assert.equal(await fourth.evaluate(b => {
        b.focus({ preventScroll: true });
        return b === document.activeElement;
      }), false, 'a folded, invisible card must not take focus');
      if (!phone) {
        await page.locator('#att-g0p1').hover({ position: { x: 40, y: 30 } });
        await page.waitForFunction(() => getComputedStyle(document.querySelector('#att-g0p1')).scale === '1.04');
        await page.waitForTimeout(350);
        await shot('fan');
      }
      // Each card leaves from where it lay in the stack.
      const card = page.locator('#att-g0p0');
      await pocket.scrollIntoViewIfNeeded();
      const lay = await card.boundingBox();
      const leave = await pocket.evaluate(async el => {
        el.click();
        await Promise.resolve();
        const wrap = document.querySelector('#att-g0p0');
        for (const a of wrap.getAnimations()) { a.pause(); a.currentTime = 0; }
        const box = wrap.getBoundingClientRect();
        wrap.getAnimations().forEach(a => a.play());
        return { x: box.x + box.width / 2, y: box.y + box.height / 2, open: el.getAttribute('aria-expanded') };
      });
      assert.equal(leave.open, 'true');
      if (phone) assert.ok(Math.abs(leave.x - lay.x - lay.width / 2) < 2 && Math.abs(leave.y - lay.y - lay.height / 2) < 2, JSON.stringify([lay, leave]));
      if (shots) { await page.waitForTimeout(110); await shot('spreading'); }
      await pocket.click();
      assert.equal(await pocket.getAttribute('aria-expanded'), 'false');
      for (const b of await page.locator('.album-pocket').all()) await b.click();
      await page.waitForFunction(() => !document.getAnimations().some(a => a.effect.target?.closest('.album')));

      assert.equal(await fourth.evaluate(b => {
        b.focus({ preventScroll: true });
        const focused = b === document.activeElement;
        b.blur();
        return focused;
      }), true, 'an expanded card must be focusable');

      // Every open group is a gapless block inside the message column, with no sideways scrolling.
      const fits = await page.locator('.album[data-open] .album-tiles .thumb img').evaluateAll(images =>
        images.map(img => getComputedStyle(img).objectFit));
      assert.ok(fits.length >= 5 && fits.every(fit => fit === 'contain'), 'album tiles show the full image');
      const blocks = await page.locator('.album-tiles').evaluateAll(all => all.map(el => {
        const box = el.getBoundingClientRect();
        const tiles = [...el.children].map(t => t.getBoundingClientRect());
        return { tiles: tiles.length, more: el.querySelector('.thumb-more')?.textContent ?? '',
          area: tiles.reduce((n, t) => n + (t.width + 3) * (t.height + 3), 0) / ((box.width + 3) * (box.height + 3)),
          inside: tiles.every(t => t.left >= box.left - 1 && t.right <= box.right + 1) && box.left >= 0 && box.right <= innerWidth };
      }));
      assert.deepEqual(blocks.map(b => [b.tiles, b.more]), [[5, ''], [2, ''], [3, ''], [4, ''], [7, ''], [8, ''], [9, '+3']]);
      for (const b of blocks) assert.ok(b.inside && b.area > .97 && b.area < 1.03, JSON.stringify(b));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (shots) for (const seq of [1, 4, 7]) {
        await page.locator(`#msg-${seq}`).scrollIntoViewIfNeeded();
        await page.waitForTimeout(400);
        await shot('chat-' + seq);
      }

      const at = async n => {
        await page.waitForFunction(n => document.querySelector('.viewer-count')?.textContent === n &&
          document.querySelector('.viewer-canvas img')?.naturalWidth > 1, n);
        await page.waitForFunction(() => document.querySelector('.viewer-pane').getAnimations().length === 0);
      };
      await page.locator('#att-g0p1 .thumb').click();
      await at('2 / 5');
      await page.locator('.viewer-peek.prev').waitFor({ state: 'attached' });
      await page.locator('.viewer-peek.next').waitFor({ state: 'attached' });
      await shot('viewer');
      if (phone) {
        // Both neighbours sit outside the screen until the finger brings one in, one gap behind the current picture.
        await drag(page, -150, { release: false });
        const mid = await page.evaluate(() => ({
          shift: getComputedStyle(document.querySelector('.viewer-pane')).translate,
          next: document.querySelector('.viewer-peek.next').getBoundingClientRect().left,
          pane: document.querySelector('.viewer-pane').getBoundingClientRect().right,
        }));
        assert.match(mid.shift, /^-150px/);
        assert.ok(Math.abs(mid.next - mid.pane - 24) < 1 && mid.next < width, JSON.stringify(mid));
        await shot('dragging');
        // The picture must continue from where the finger left it, not jump back first.
        const start = await page.evaluate(async () => {
          window.finishDrag();
          await new Promise(requestAnimationFrame);
          const pane = document.querySelector('.viewer-pane');
          return { left: pane.getBoundingClientRect().left, frames: pane.getAnimations()[0]?.effect.getKeyframes()[0].translate, width: pane.offsetWidth };
        });
        assert.equal(parseFloat(start.frames), start.width + 24 - 150, JSON.stringify(start));
        await at('3 / 5'); // the document between pictures 2 and 3 is not part of the group
        await drag(page, -40);
        await at('3 / 5');
        await drag(page, 120);
        await at('2 / 5');
        await drag(page, 120);
        await at('1 / 5');
        await drag(page, 160, { release: false });
        assert.match(await page.evaluate(() => getComputedStyle(document.querySelector('.viewer-pane')).translate), /^24px/, 'the end of the group gives a little');
        await page.evaluate(() => window.finishDrag());
        await at('1 / 5');
        await drag(page, 120, { startX: 20 });
        await page.locator('.viewer').waitFor({ state: 'detached' });
      } else {
        for (const n of ['3 / 5', '4 / 5', '5 / 5', '5 / 5']) { await page.keyboard.press('ArrowRight'); await at(n); }
        assert.equal(await page.locator('.viewer-step.next').getAttribute('aria-disabled'), 'true');
        await page.locator('.viewer-step.prev').click();
        await at('4 / 5');
        await page.keyboard.press('Escape');
        await page.locator('.viewer').waitFor({ state: 'detached' });
      }
      // The folded tile opens the ninth picture; the rest follow in the viewer.
      await page.locator('#att-g6p8 .thumb').click();
      await at('9 / 12');
      await page.locator('.viewer-step.next').click();
      await at('10 / 12');
      await page.locator('.viewer-bar > button:last-child').click();
      await page.locator('.viewer').waitFor({ state: 'detached' });
      // A lone picture keeps its shape and has no counter.
      await page.locator('#att-g7p0 .thumb').click();
      await page.locator('.viewer-canvas img').waitFor();
      assert.equal(await page.locator('.viewer-count, .viewer-peek, .viewer-pane.strip').count(), 0);
      assert.deepEqual(errors, []);
      console.log('PASS', engine.name(), width, height);
      await page.close();
    }
  } finally { await browser.close(); }
}
