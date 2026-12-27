// Run against a production build. Only synthetic API data is used.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, file, list, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const other = { ...conversation, id: 'conv_other', title: 'Second fixture' };
const task = { work_item_id: 'synthetic_new', title: 'Field check', status: 'pending', executor: null,
  conversation_id: conversation.id, updated_at: conversation.updated_at, outstanding_inputs: 0 };
const detail = { work_item: task, not_yet_incorporated_seqs: [], instructions: [], questions: [], results: [], runs: [], materials: [], next_actions: [] };

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
      locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    // A pending permission request can be cancelled without using a real microphone.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaDevices', {
        value: { getUserMedia: () => new Promise(() => {}), enumerateDevices: async () => [] },
      });
      window.MediaRecorder ??= class {}; // absent from WebKit builds for Linux; nothing is recorded here
    });
    const overview = '/api/work-items/' + task.work_item_id;
    await mockApi(page, { '/api/conversations': list([conversation, other]), ...conversationResponses(other, [], []),
      [prefix + '/schedules']: list([]), ['/api/conversations/' + other.id + '/schedules']: list([]),
      [overview]: detail, [overview + '/traces']: list([]), [prefix + '/agent-access']: { tokens: [], claims: [] },
      [prefix + '/exports']: list([]), [prefix + '/share-links']: list([]), [prefix + '/invitations']: list([]) });
    let releaseList;
    const listGate = new Promise(resolve => { releaseList = resolve; });
    let listRequests = 0;
    await page.route('**' + prefix + '/work-items', async route => {
      if (++listRequests > 1) return route.fallback();
      await listGate;
      return route.fulfill({ status: 503, json: { detail: 'List unavailable' } });
    });
    const go = async id => {
      await page.goto(base + '/#/c/' + id);
      await page.locator('.composer textarea').waitFor();
    };
    const pressed = async loc => {
      await loc.evaluate(el => new Promise((resolve, reject) => {
        const until = performance.now() + 1500;
        function check() {
          if (document.activeElement === el) resolve();
          else if (performance.now() > until) reject(new Error('Expected focus on ' + el.outerHTML.slice(0, 90) + ', found ' + document.activeElement?.outerHTML.slice(0, 110)));
          else requestAnimationFrame(check);
        }
        check();
      }));
    };
    const tasks = async () => {
      await page.getByRole('button', { name: '会话操作' }).tap();
      await page.getByRole('menuitem', { name: /^任务/ }).tap();
    };
    const work = page.locator('.work-panel');
    const editor = page.locator('.composer textarea');
    await go(conversation.id);
    await editor.fill('Keep this conversation draft');

    const blockedShells = [];
    await page.route(/\/assets\/(FileDrawer|FileViewer|VoiceRecorderBar)-[^/]+\.js$/, route => {
      blockedShells.push(route.request().url());
      return route.abort();
    });
    // A text file no longer needs a separate reader chunk. A failed file read
    // should remain retryable without dismissing the preview or its draft.
    await page.route('**/api/attachments/att_mobile/text*', route => route.fulfill({ status: 503 }), { times: 1 });
    let failedReader = false;
    await page.route('**/assets/TextPreview-*.js', route => { failedReader = true; return route.abort(); });
    const files = page.locator('.header-actions').getByRole('button', { name: '文件', exact: true });
    await files.tap();
    const drawer = page.getByRole('dialog', { name: '会话文件' });
    await drawer.waitFor();
    const preview = drawer.getByRole('button', { name: '预览', exact: true });
    await preview.tap();
    const viewer = page.locator('.viewer');
    await viewer.getByRole('alert').filter({ hasText: '读取失败' }).waitFor();
    await viewer.getByRole('button', { name: '重试', exact: true }).click();
    await viewer.locator('.text-preview-scroll').waitFor();
    assert.equal(failedReader, false);
    const actions = viewer.locator('.viewer-text-actions');
    assert.ok(await actions.evaluate(bar => [...bar.children].every(el => {
      const r = el.getBoundingClientRect();
      return r.bottom <= innerHeight + 1 && r.height >= 44 && r.left >= 0 && r.right <= innerWidth;
    })));
    await page.setViewportSize({ width: 320, height: 640 });
    await actions.getByRole('button', { name: '文件信息' }).click();
    await pressed(viewer.locator('.viewer-info'));
    assert.ok(await actions.evaluate(bar => {
      const top = bar.closest('.viewer-body').getBoundingClientRect().top;
      return [...bar.children].every(el => el.getBoundingClientRect().top >= top - 1);
    }), 'the viewer header must not cover either action after opening file info');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.keyboard.press('Shift+Tab');
    await pressed(actions.getByRole('link', { name: '下载原文件' }));
    await page.keyboard.press('Tab');
    await pressed(viewer.locator('.viewer-info'));
    assert.ok(await viewer.locator('.viewer-head').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
    assert.match(await viewer.getByRole('link', { name: '下载原文件' }).first().getAttribute('href'), /\/att_mobile\/content$/);
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'detached' });
    await pressed(preview);
    // A reader that is still lazy must fail inside the viewer, preserving navigation.
    await page.route('**/api/attachments/att_mobile/revisions*', route => route.fulfill({ json: {
      linked: false, latest_attachment_id: file.id,
      versions: [{ ...file, preview: 'pdf', text_preview: false, attachment_id: file.id, version: 1, available: true, role: 'original', seq: 1 }],
    } }));
    let blockedPdf = false;
    await page.route('**/assets/PdfPreview-*.js', route => { blockedPdf = true; return route.abort(); });
    await preview.tap();
    await viewer.getByRole('alert').filter({ hasText: '无法生成预览' }).waitFor();
    assert.ok(blockedPdf);
    assert.match(await viewer.getByRole('link', { name: '下载原文件' }).first().getAttribute('href'), /\/att_mobile\/content$/);
    await page.evaluate(() => history.back());
    await viewer.waitFor({ state: 'detached' });
    await pressed(preview);
    await drawer.getByRole('button', { name: '关闭文件列表' }).press('Enter');
    await pressed(files);

    const mic = page.getByRole('button', { name: '录音速记' });
    await mic.tap();
    const cancel = page.getByRole('button', { name: '取消录音' });
    await pressed(cancel);
    await cancel.press('Enter');
    await pressed(mic);
    assert.equal(await editor.inputValue(), 'Keep this conversation draft');
    assert.deepEqual(blockedShells, []);

    // Switch away from a working input. A rejected second device must not discard or upload the first clip.
    await page.evaluate(() => {
      Object.defineProperty(window, 'AudioContext', { value: undefined, configurable: true });
      Object.defineProperty(window, 'webkitAudioContext', { value: undefined, configurable: true });
      Object.assign(navigator.mediaDevices, {
        async getUserMedia(options) {
          if (options.audio.deviceId?.exact === 'second') throw new Error('second mic denied');
          return { getAudioTracks: () => [{ label: 'first', getSettings: () => ({ deviceId: 'first' }) }],
            getTracks: () => [] };
        },
        async enumerateDevices() {
          return ['first', 'second'].map(deviceId => ({ deviceId, kind: 'audioinput', label: deviceId }));
        },
      });
      window.MediaRecorder = class {
        start() { this.state = 'recording'; }
        stop() {
          this.state = 'inactive';
          setTimeout(() => {
            this.ondataavailable({data: new Blob(['test'])});
            this.onstop();
          }, 10);
        }
      };
    });
    await mic.tap();
    await page.getByLabel('切换麦克风', { exact: true }).selectOption('second');
    await page.getByRole('button', { name: '保留本段并换麦' }).tap();
    await page.getByRole('alert').filter({ hasText: 'second mic denied' }).waitFor();
    assert.equal(await page.locator('.voice-rec-wrap audio').count(), 1);
    assert.equal(await page.locator('.pending-list').count(), 0);
    await page.getByRole('button', { name: '放弃录音' }).tap();
    assert.equal(await editor.inputValue(), 'Keep this conversation draft');

    await tasks();
    await work.locator('.work-empty[role="status"]').waitFor();
    assert.equal(await work.getByText('这个会话还没有任务。').count(), 0);
    releaseList();
    const problem = work.getByRole('alert').filter({ hasText: 'List unavailable' });
    await problem.getByRole('button', { name: '重试' }).tap();
    await work.getByText('这个会话还没有任务。').waitFor();
    const create = work.getByRole('button', { name: '新建任务', exact: true });
    const resume = work.getByRole('button', { name: '继续编辑任务草稿' });
    const title = work.getByLabel('任务名称'), instructions = work.getByLabel('要做什么');
    await create.tap();
    await title.fill('Field check');
    await instructions.fill('Retain the task instructions');
    await work.getByRole('button', { name: '关闭任务面板' }).tap();
    await tasks();
    assert.equal(await title.inputValue(), 'Field check');
    await work.getByRole('button', { name: '返回任务列表' }).tap();
    await resume.press('Enter');
    assert.equal(await instructions.inputValue(), 'Retain the task instructions');

    await go(other.id);
    await tasks();
    await create.waitFor();
    assert.equal(await resume.count(), 0);
    await go(conversation.id);
    await tasks();
    await resume.tap();
    assert.equal(await title.inputValue(), 'Field check');
    assert.equal(await instructions.inputValue(), 'Retain the task instructions');

    const writes = [];
    let finishCreate;
    const createGate = new Promise(resolve => { finishCreate = resolve; });
    await page.route('**' + prefix + '/work-items', async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      writes.push(route.request().postDataJSON());
      await createGate;
      if (writes.length === 1) return route.fulfill({ status: 503, json: { detail: 'Submission unavailable' } });
      return route.fulfill({ json: detail });
    });
    await work.getByRole('button', { name: '创建任务' }).tap();
    await work.getByRole('button', { name: '关闭任务面板' }).tap();
    await tasks();
    assert.equal(await instructions.isDisabled(), true);
    assert.equal(await work.getByRole('button', { name: '创建中…' }).isDisabled(), true);
    finishCreate();
    await work.getByRole('alert').filter({ hasText: 'Submission unavailable' }).waitFor();
    assert.equal(await instructions.inputValue(), 'Retain the task instructions');
    assert.equal(await instructions.isDisabled(), true);
    await work.getByRole('button', { name: '原样重试' }).tap();
    await work.getByRole('heading', { name: 'Field check' }).waitFor();
    await work.getByRole('button', { name: '返回任务列表' }).press('Enter');
    await create.waitFor();
    assert.equal(writes.length, 2);
    assert.equal(writes[0].instructions, 'Retain the task instructions');
    assert.ok(writes[0].client_message_id);
    assert.deepEqual(writes[1], writes[0], 'retry must preserve the request and its receipt key');
    await create.tap();
    assert.equal(await title.inputValue(), '');
    await title.fill('Discard this draft');
    await work.getByRole('button', { name: '取消', exact: true }).tap();
    await page.reload();
    await tasks();
    await create.waitFor();
    assert.equal(await resume.count(), 0);
    console.log('PASS', engine.name(), 'instant file and voice controls, reader failure and return focus, isolated task draft, submit and cancel');
  } finally {
    await browser.close();
  }
}
