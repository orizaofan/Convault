import assert from 'node:assert/strict';

const now = '2026-11-20T12:00:00Z';
const title = 'QuarterlyPlanning'.repeat(9);
const conversation = {
  id: 'conv_mobile', title, created_at: now, updated_at: now, archived: false, last_message_at: now,
  last_seq: 1, message_count: 1, attachment_count: 1, attachment_bytes: 128, created_via: 'web',
};
const file = {
  id: 'att_mobile', conversation_id: conversation.id, conversation_title: title, message_id: 'msg_mobile',
  message_seq: 1, original_name: title + '.txt', detected_mime: 'text/plain', created_at: now,
  source_kind: 'web', size_bytes: 128, sha256: 'a'.repeat(64), kind: 'document', text_preview: true,
  content_index: { state: 'unsupported' },
};
const message = {
  id: file.message_id, seq: 1, conversation_id: conversation.id, created_at: now,
  source: { kind: 'web' }, text: title, attachments: [file],
};
const result = {
  type: 'conversation', conversation_id: conversation.id, conversation_title: title,
  timestamp: now, excerpt: title, excerpt_parts: [[title, true]], web_url: '#/c/' + conversation.id,
};
const me = { kind: 'user', user_id: 1, username: 'mobile-reader', role: 'admin' };
const list = items => ({ items, total: items.length, next_cursor: null });
const prefix = '/api/conversations/' + conversation.id;
function conversationResponses(conv, messages, files) {
  const path = '/api/conversations/' + conv.id;
  return {
    [path]: conv,
    [path + '/messages']: { items: messages, has_more: false },
    [path + '/agent-access']: { tokens: [], claims: [] },
    [path + '/executors']: { executors: [] },
    [path + '/topology']: {
      conversation: { id: conv.id, title: conv.title },
      counts: {
        callable_machines: 0,
        executing_machines: 0,
        waiting_user_machines: 0,
        ready_machines: 0,
        standby_machines: 0,
        busy_elsewhere_machines: 0,
        paused_machines: 0,
        observer_agents: 0,
        ungranted_executors: 0,
        open_groups: 0,
        total_groups: 0,
        parallel_active_groups: 0,
      },
      machines: [],
      task_groups: [],
    },
    [path + '/pins']: list([]),
    [path + '/work-items']: list([]),
    [path + '/transfers']: { transfers: [] },
    [path + '/files']: list(files),
    [path + '/content-index']: { states: {}, files: files.length, supported: 0 },
  };
}
const responses = {
  '/api/spaces': {items: []},
  '/api/auth/providers': { google: false },
  '/api/auth/me': me,
  '/api/ops/backup': { last_at: null, bytes: null, reminder_days: 7, overdue: false },
  '/api/auth/sessions': { items: [] },
  '/api/config': { max_message_chars: 50000, max_attachments_per_message: 32 },
  '/api/work-items/continue': { sections: [], attention: 0 },
  '/api/steward/badge': { attention: false },
  '/api/conversations': list([conversation]),
  ...conversationResponses(conversation, [message], [file]),
  '/api/files': list([file, { ...file, id: 'att_next', original_name: 'other-notes.txt' }]),
  '/api/tokens': list([]),
  '/api/attachments/att_mobile': file,
  '/api/attachments/att_mobile/revisions': {
    linked: false, latest_attachment_id: file.id,
    versions: [{ ...file, attachment_id: file.id, version: 1, available: true, role: 'original', seq: 1 }],
  },
  '/api/account/usage': {
    ...me, conversation_count: 1, quota_bytes: 1024,
    storage: { attachment_count: 1, attachment_bytes: 128, by_kind: [], top_conversations: [] },
  },
  '/api/admin/self-host-settings': {
    public_base_url: 'http://localhost:8080',
    mcp_url: 'http://localhost:8080/mcp',
    default_user_quota_bytes: 2 * 1024 ** 3,
    default_space_quota_bytes: 5 * 1024 ** 3,
    global_fallback_quota_bytes: 0,
    google_oauth: {
      enabled: false,
      client_id_masked: null,
      javascript_origin: 'http://localhost:8080',
      callback_url: 'http://localhost:8080/api/auth/google/callback',
    },
  },
  '/api/search': list([result]),
};
async function mockApi(page, overrides = {}) {
  const routes = { ...responses, ...overrides };
  // Leave the event stream connecting. A refused stream is retried every few seconds and checks the session each
  // time; WebKit reports those requests as page errors when a reload cancels them. A suite's own stream is kept.
  await page.addInitScript(() => {
    if (!/\[native code\]/.test(Function.prototype.toString.call(window.EventSource))) return;
    window.EventSource = class extends EventTarget {
      readyState = 0;
      close() { this.readyState = 2; }
    };
  });
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/events') return route.fulfill({ status: 204, body: '' });
    if (url.pathname === '/api/attachments/att_mobile/text') return route.fulfill({ contentType: 'text/plain', body: title });
    if (url.searchParams.has('after_seq') && url.pathname.endsWith('/messages')) return route.fulfill({ json: list([]) });
    assert.equal(route.request().method(), 'GET');
    assert.ok(url.pathname in routes, 'Missing mobile fixture for ' + url.pathname);
    return route.fulfill({ json: routes[url.pathname] });
  });
}

/** React may paint a send error one render before restoring the text. */
async function draftIs(page, text) {
  await page.waitForFunction(expected => document.querySelector('.composer-box textarea')?.value === expected,
    text, { timeout: 3000 });
  assert.equal(await page.getByLabel('消息内容').inputValue(), text);
}

/** Phone sheets, menus and viewers add a history entry, and closing one steps back after it has left the
 *  screen. Navigating before that step lands lets it undo the navigation. */
async function layersClosed(page) {
  const deadline = Date.now() + 5000;
  while (await page.evaluate(() => history.state?.cvLayer != null)) {
    assert.ok(Date.now() < deadline, 'a closed layer is still in the browser history');
    await page.waitForTimeout(20);
  }
}

export { draftIs, layersClosed, conversation, conversationResponses, file, list, message, mockApi, prefix };
