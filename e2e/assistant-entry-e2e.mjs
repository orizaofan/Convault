import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:5173';
for (const [engine, width] of [[webkit, 402], [chromium, 1280]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 890 }, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const room = { id: 8, name: '团队', kind: 'external_room', status: 'active', role: 'owner',
      member_count: 1, max_members: 8, can_manage: true, archived: false, invites: [],
      members: [{ user_id: 1, username: 'mobile-reader', role: 'owner' }] };
    const agent = { name: '助理', agent_id: 'a1', token_id: 'project_token', accepting_work: true, has_access: true, permissions: [] };
    const m = { ...message, source: {kind:'web', author_user_id:1}, attachments: [], text:'还有多少座位？' };
    const conv = { ...conversation, title:'会议室座位' };
    const data = conversationResponses(conv, [m], []);
    const machine = { ...agent, state:'ready', role_kind:'executor', assignable_by_you:true, capabilities:[] };
    data[prefix+'/topology'].machines=[machine,{...machine,state:'paused',token_id:'paused'}];
    await mockApi(page, { ...data, '/api/spaces':{items:[room]}, '/api/spaces/8': room,
      '/api/spaces/8/participants': {items:[agent, {...agent,agent_id:'a2',token_id:'other',expired:true}, {...agent,agent_id:'a3',token_id:'paused',accepting_work:false}]},
      '/api/spaces/8/external-agents':{items:[]} });
    const creates = [], jobs = [];
    for (const path of ['/api/conversations', prefix+'/work-items']) {
      await page.route(u => u.pathname === path, r => {
        if (r.request().method() !== 'POST') return r.fallback();
        assert.equal(r.request().headers()['x-convault-space'], '8');
        const body = r.request().postDataJSON();
        if (path === '/api/conversations') {
          creates.push(body);
          return r.fulfill({status:201,json:conv});
        }
        jobs.push(body);
        return jobs.length === 1 ? r.fulfill({status:503,json:{detail:'retry task'}}) : r.fulfill({status:201,json:{}});
      });
    }
    await page.goto(base+'/#/w/8/settings/space');
    await page.getByRole('button',{name:'问这个助手'}).click();
    const form = page.locator('.ask-assistant');
    await form.locator('textarea').fill('会议室座位\n请核算可用座位。');
    await form.getByRole('button',{name:'发送问题'}).dblclick();
    await form.getByRole('alert').waitFor();
    assert.equal(jobs.length,1);
    await form.getByRole('button',{name:'重试'}).click();
    await page.waitForURL('**/#/w/8/c/'+conv.id);
    assert.equal(creates.length,1);
    assert.equal(creates[0].title,'会议室座位');
    assert.ok(creates[0].client_request_id);
    assert.equal(jobs.length,2);
    assert.deepEqual(jobs[0],jobs[1]);
    assert.equal(jobs[0].executor_token_id,agent.token_id);
    assert.ok(jobs[0].client_message_id);
    await page.locator('.ask-record button').waitFor();
    assert.equal(jobs.length,2);
    await page.locator('.ask-record button').click();
    await page.locator('.ask-record button').waitFor({state:'hidden'});
    assert.deepEqual(jobs[2].material_ids,[m.id]);
    assert.equal(jobs.length,3);
    assert.deepEqual(errors,[]);
    console.log('PASS assistant entry, retry and explicit dispatch',width);
  } finally { await browser.close(); }
}
