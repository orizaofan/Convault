// Run on a synthetic, signed-in workspace (see task-detail-loading-e2e.mjs).
// Also used inside the offline iPhone harness. Hold each response independently.
export async function checkTaskDetail({ task, scenario, navigation, chatDelay = 0, detailDelay = 0 }) {
  const one = selector => document.querySelector(selector);
  const check = (value, msg) => { if (!value) throw new Error(scenario + ' / ' + msg); };
  const sleep = ms => new Promise(done => setTimeout(done, ms));
  const until = async (fn, desc) => {
    const end = performance.now() + 6500;
    while (!fn() && performance.now() < end) await sleep(20);
    check(fn(), desc);
    return fn();
  };
  const gate = () => {
    let release;
    const wait = new Promise(done => { release = done; });
    return { wait, release };
  };
  const messages = gate(), first = gate(), second = gate();
  const preview = scenario === 'cached-preview';
  const hasQuestion = scenario === 'source' || scenario === 'reply' || preview;
  const events = [];
  const webkit = Object.getOwnPropertyDescriptor(window, 'webkit');
  const question = { kind: 'question', seq: 1, message_id: 'msg_one', text: '使用哪一段录音？',
    created_at: task.created_at, by: { kind: 'agent', token_name: '剪辑助手' } };
  const a = hasQuestion ? { ...task, status: 'waiting_for_user', phase: { code: 'needs_answer' } } : task;
  const b = { ...a, work_item_id: 'wi_second', title: '第二个测试任务' };
  const chat = '/api/conversations/' + a.conversation_id;
  const calls = [], traces = [], writes = [], times = {};
  const original = window.fetch;
  const result = item => ({
    work_item: item, materials: [], questions: hasQuestion ? [question] : [], open_question: hasQuestion ? question : null,
    results: [], instructions: [], runs: [],
    not_yet_incorporated_seqs: [], next_actions: [], relationships: [], latest_result: null
  });
  let start;
  const note = key => { times[key] ??= Math.round(performance.now() - start); };
  window.fetch = async (url, options) => {
    const path = new URL(url.url || url, location.href).pathname;
    if ((options?.method || url.method || 'GET') !== 'GET') {
      writes.push(path);
      throw Error('fixture is read-only');
    }
    if (path === chat + '/work-items') return Response.json({ items: [a, b] });
    if (path === chat + '/messages') {
      note('chatRequest');
      if (chatDelay) await sleep(chatDelay);
      else await messages.wait;
      note('chatResponse');
      if (hasQuestion) {
        const page = await (await original(url, options)).json();
        const firstMessage = page.items[0];
        Object.assign(firstMessage, { id: question.message_id, text: question.text, attachments: [],
          work: { kind: 'question', work_item_id: a.work_item_id } });
        return Response.json(page);
      }
      if (scenario === 'chat-error') return Response.json({ detail: 'Offline' }, { status: 503 });
    }
    for (const item of [a, b]) {
      const detail = '/api/work-items/' + item.work_item_id;
      if (path === detail + '/traces') {
        traces.push(item.work_item_id);
        return Response.json({ items: [] });
      }
      if (path !== detail) continue;
      note('detailRequest');
      calls.push(item.work_item_id);
      if (detailDelay) await sleep(detailDelay);
      else await (item === a ? first : second).wait;
      if (scenario === 'retry' && calls.length === 1) return Response.json({ detail: 'Offline' }, { status: 503 });
      if (scenario === 'mismatch') return Response.json(result({ ...item, conversation_id: 'conv_other' }));
      return Response.json(result(item));
    }
    return original(url, options);
  };
  const title = () => one('.work-panel .work-detail .work-heading h4')?.textContent;
  const close = () => one('.work-panel .panel-head button:last-child').click();
  try {
    if (preview) {
      const [source, styles] = navigation;
      Object.defineProperty(window, 'webkit', { configurable: true, value: {
        messageHandlers: { cvNavigation: { postMessage(event) {
          if (event.event === 'taskDetail') events.push(event);
        } } }
      } });
      new Function('documentID', 'styles', 'nativeSettings', source)('cache-test', styles, true);
    }
    const tab = await until(() => one('.sidebar .list-tabs button:nth-child(2)'), 'tasks tab');
    tab.click();
    const link = await until(() => one('.work-list a.work-item-row[href$="/w/' + a.work_item_id + '"]'), 'task link');
    start = performance.now();
    link.click();
    await until(() => one('.work-panel .work-pending')?.textContent.includes(a.title), 'scoped pending title');
    note('summary');
    check(!one('.work-pending button, .work-detail'), 'action appeared before overview');
    await until(() => calls.length && times.chatRequest != null, 'concurrent requests');
    check(times.chatResponse == null, 'overview waited for history');
    if (preview) {
      await until(() => events[0]?.phase === 'loading', 'iPhone did not request cached body');
      check(events[0].id === a.work_item_id && events[0].conversation === a.conversation_id, 'wrong cache key');
      first.release();
      const snapshot = await until(() => events.find(e => e.phase === 'ready'), 'missing task body');
      check(snapshot.question === question.text && !snapshot.instruction && !snapshot.result, 'incorrect cached text');
      check(Object.keys(snapshot).every(k => ['version','documentID','event','phase','conversation','id',
        'title','question','instruction','result'].includes(k)), 'unexpected detail payload');
      close();
      await until(() => events.at(-1)?.phase === 'close', 'stale task preview');
    } else if (scenario === 'switch') {
      location.hash = '#/c/' + b.conversation_id + '/w/' + b.work_item_id;
      await until(() => one('.work-pending')?.textContent.includes(b.title), 'second task');
      second.release();
      await until(() => title() === b.title, 'second result');
      first.release();
      await sleep(150);
      check(title() === b.title && traces.length === 1 && traces[0] === b.work_item_id, 'obsolete response propagated');
    } else if (scenario === 'retry' || scenario === 'mismatch') {
      first.release();
      const retry = await until(() => one('.work-panel [role=alert] button'), 'retry');
      check(!title() && !traces.length, 'failed or mismatched overview was used');
      if (scenario === 'retry') {
        retry.click();
        await until(() => title() === a.title && calls.length === 2, 'retry failed');
      }
    } else if (scenario === 'early-close') {
      close();
      await until(() => !one('.work-panel'), 'close pending panel');
      first.release();
    } else {
      if (scenario === 'chat-error') messages.release();
      if (scenario === 'refresh') {
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('online'));
        check(calls.length === 1, 'overlapping refresh');
      }
      first.release();
      await until(() => title() === a.title, 'task body');
      note('body');
      if (scenario === 'refresh') await until(() => calls.length === 2, 'trailing refresh');
      if (hasQuestion) {
        const action = scenario === 'reply' ? '.work-question .primary' : '.work-question .link-btn';
        (await until(() => one(action), 'missing question action')).click();
        if (scenario === 'reply') await until(() => one('.reply-q'), 'missing reply');
        await sleep(90);
        check(!one('.conversation .inline-alert'), 'source reported missing before chat was ready');
        messages.release();
        if (scenario === 'source') await until(() => one('#msg-1.highlight'), 'source was not located');
        else await until(() => one('#msg-1') && one('.reply-q')?.textContent === question.text, 'lost reply');
      }
      if (scenario === 'timing') {
        check(times.chatResponse == null, 'task body blocked by history');
        await until(() => times.chatResponse != null, 'history finished');
      }
    }
    if (one('.work-panel')) close();
    messages.release();
    await until(() => times.chatResponse != null && !one('.work-panel'), 'dismissal');
    await sleep(220);
    check(!one('.work-panel'), 'delayed history reopened task');
    if (scenario === 'early-close') check(!traces.length, 'traces requested after close');
    check(!writes.length, 'unexpected write');
    check(calls.length === (['retry', 'switch', 'refresh', 'reply'].includes(scenario) ? 2 : 1), 'duplicate reads');
    return times;
  } finally {
    messages.release();
    first.release();
    second.release();
    if (preview) {
      window.cvPhone?.dispose();
      if (webkit) Object.defineProperty(window, 'webkit', webkit);
      else delete window.webkit;
    }
    window.fetch = original;
  }
}
