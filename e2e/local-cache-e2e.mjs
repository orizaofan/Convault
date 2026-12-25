// Run against the Vite dev server: exercises the real cache module and browser storage.
import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { file, list, mockApi } from './conversation-fixture.mjs';
const base = process.env.BASE_URL || 'http://localhost:56123';
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.route('**/api/**', r => r.fulfill({ status: 401, json: { detail: 'test session' } }));
    await page.goto(base);
    const result = await page.evaluate(async () => {
      const cache = await import('/src/localFileCache.ts');
      const scope = await import('/src/storageScope.ts');
      const check = (value, message) => { if (!value) throw new Error(message); };
      for (const prefix of ['会议记录', 'report', '📚']) {
        const name = cache.safeOsFileName(prefix.repeat(200) + '.docx');
        check(name.endsWith('.docx') && new TextEncoder().encode(name).length <= 180, 'keep Office extension');
        check(decodeURIComponent(encodeURIComponent(name)) === name, 'complete Unicode characters');
      }
      const nativeFetch = window.fetch.bind(window);
      let calls = 0;
      let gate = null;
      window.fetch = async (input, options) => {
        if (!String(input).includes('/api/attachments/')) return nativeFetch(input, options);
        calls++;
        if (gate) {
          const pending = gate; gate = null;
          pending.signal = options.signal;
          pending.started();
          // Deliberately ignore abort: stale completion still must not persist or expose data.
          await pending.wait;
        }
        return new Response('private file bytes', { headers: { 'content-type': 'text/plain' } });
      };
      const defer = () => {
        let release, started;
        const wait = new Promise(r => { release = r; });
        const began = new Promise(r => { started = r; });
        gate = { wait, release, started, began, signal: null };
        return gate;
      };
      const meta = id => ({ attachmentId: id, sha256: 'test-hash', originalName: 'test.txt', sizeBytes: 18 });
      const settle = p => p.then(value => ({ value }), e => ({ error: e.name }));
      const empty = async uid => {
        for (let i = 0; i < 100; i++) {
          if (!(await cache.listLocalCacheEntries(uid)).length) return;
          await new Promise(r => setTimeout(r, 10));
        }
        throw new Error('cache did not clear');
      };
      scope.setStorageUserId(99123);
      cache.setLocalCachePrefs({ clearOnLogout: true });
      const [first, second] = await Promise.all([cache.cacheAttachmentToLocal(meta('dedup')), cache.cacheAttachmentToLocal(meta('dedup'))]);
      check(calls === 1 && first === second, 'downloads deduplicate');
      check(await (await nativeFetch(first)).text() === 'private file bytes', 'cached bytes readable');
      check((await cache.listLocalCacheEntries()).length === 1, 'ledger persisted');
      await cache.clearAllLocalCache();
      check(await cache.resolveCachedBlobUrl(meta('dedup')) === null, 'cleared URL not resolved');

      scope.setStorageSpaceId(7);
      let pending = defer();
      let task = settle(cache.cacheAttachmentToLocal(meta('space')));
      await pending.began;
      scope.setStorageSpaceId(8); pending.release();
      check((await task).value, 'switching space allows the original download');
      check((await cache.listLocalCacheEntries())[0].spaceId === 7, 'original space attribution retained');

      pending = defer(); task = settle(cache.cacheAttachmentToLocal(meta('logout')));
      await pending.began; scope.setStorageUserId(null); pending.release();
      check((await task).error === 'AbortError' && pending.signal.aborted, 'logout aborts and fences late response');
      await empty(99123);

      scope.setStorageUserId(99123);
      pending = defer(); task = settle(cache.cacheAttachmentToLocal(meta('clear')));
      await pending.began; await cache.clearAllLocalCache(); pending.release();
      check((await task).error === 'AbortError', 'manual clear fences late response');
      check((await cache.listLocalCacheEntries()).length === 0, 'manual clear stays empty');

      pending = defer(); task = settle(cache.cacheAttachmentToLocal(meta('remove')));
      await pending.began; await cache.removeAttachmentFromLocal('remove'); pending.release();
      check((await task).error === 'AbortError', 'individual delete cancels download');

      cache.setLocalCachePrefs({ clearOnLogout: false });
      pending = defer(); task = settle(cache.cacheAttachmentToLocal(meta('switch')));
      await pending.began; scope.setStorageUserId(99124); scope.setStorageUserId(99123); pending.release();
      check((await task).error === 'AbortError', 'A -> B -> A cannot revive an old download');

      await cache.cacheAttachmentToLocal(meta('read'));
      scope.setStorageUserId(99124); scope.setStorageUserId(99123); // discard the object URL pool
      const read = cache.resolveCachedBlobUrl(meta('read'));
      scope.setStorageUserId(99124);
      check(await read === null, 'queued read cannot return prior account bytes');
      scope.setStorageUserId(99123);
      await cache.clearAllLocalCache();

      let clicks = 0;
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { clicks++; };
      // The fallback now uses a direct anchor. Fence logout while the cache lookup is queued.
      await cache.saveAttachmentToDisk(meta('control'));
      check(clicks === 1, 'a normal save triggers one browser download');
      clicks = 0;
      task = settle(cache.saveAttachmentToDisk(meta('save')));
      scope.setStorageUserId(null);
      await task;
      check(clicks === 0, 'cancelled save never triggers fallback download');
      HTMLAnchorElement.prototype.click = click;

      // Force IndexedDB and pause inside a storage write. Clear must wait for it.
      scope.setStorageUserId(99123);
      // WebKit builds for Linux have no navigator.storage at all on a plain http address.
      Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: async () => { throw new Error('test fallback'); } } });
      const arrayBuffer = Blob.prototype.arrayBuffer;
      let releaseWrite, startWrite;
      const writeGate = new Promise(r => { releaseWrite = r; });
      const writing = new Promise(r => { startWrite = r; });
      Blob.prototype.arrayBuffer = async function () { startWrite(); await writeGate; return arrayBuffer.call(this); };
      task = settle(cache.cacheAttachmentToLocal(meta('write-race')));
      await writing;
      const clear = cache.clearAllLocalCache();
      releaseWrite();
      check((await task).error === 'AbortError', 'clear fences in-progress storage write');
      await clear;
      Blob.prototype.arrayBuffer = arrayBuffer;
      check((await cache.listLocalCacheEntries()).length === 0, 'write cleanup leaves no ledger');
      const cached = await cache.cacheAttachmentToLocal(meta('idb'));
      scope.setStorageUserId(99124); scope.setStorageUserId(99123);
      const restored = await cache.resolveCachedBlobUrl(meta('idb'));
      check(cached && restored && await (await nativeFetch(restored)).text() === 'private file bytes', 'IndexedDB bytes survive reload of URL pool');
      await cache.clearAllLocalCache();
      return { passed: true };
    });
    assert.deepEqual(result, { passed: true });

    const gallery = await browser.newPage({ serviceWorkers: 'block' });
    const images = ['a', 'b'].map(id => ({
      ...file, id, conversation_id: 'conv_' + id, conversation_title: 'Album ' + id,
      original_name: id + '.png', preview: 'image', previewable_image: true, text_preview: false,
      sha256: id.repeat(64), mime: 'image/png', detected_mime: 'image/png', kind: 'image',
    }));
    const routes = { '/api/files': list(images) };
    for (const image of images) {
      routes['/api/attachments/' + image.id + '/revisions'] = {
        linked: false, latest_attachment_id: image.id,
        versions: [{ ...image, attachment_id: image.id, version: 1, available: true, role: 'original', seq: 1 }],
      };
    }
    await mockApi(gallery, routes);
    await gallery.route(/\/api\/attachments\/[ab]\/(view|thumbnail|content)/, route => route.fulfill({
      contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
    }));
    await gallery.goto(base + '/#/library');
    await gallery.locator('.library-list .file-name-button').first().click();
    for (const image of images) {
      if (image.id === 'b') await gallery.locator('.viewer-step.next').click();
      const cached = await gallery.evaluate(async id => {
        const cache = await import('/src/localFileCache.ts');
        for (let i = 0; i < 100; i++) {
          const entry = (await cache.listLocalCacheEntries()).find(e => e.attachmentId === id);
          if (entry) return entry;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error('Missing cached image ' + id);
      }, image.id);
      assert.equal(cached.conversationId, image.conversation_id);
      assert.equal(cached.conversationTitle, image.conversation_title);
    }
    console.log(engine.name(), 'cache persistence, logout/clear/write races, account isolation and fallback passed');
  } finally { await browser.close(); }
}
