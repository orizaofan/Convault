import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { layersClosed, mockApi, conversation } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
for (const [engine, width] of [[webkit, 402], [chromium, 1280]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width,height:874},locale:'zh-CN',serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const space = {id:7, name:'项目', status:'active', role:'owner', archived:true,
      can_manage:true, members:[{user_id:1,username:'Alice',role:'owner'}], invites:[], max_members:8, member_count:1};
    await mockApi(page, {
      "/api/organizations": {items: []},
      "/api/spaces/7/participants": {items: []}, "/api/agents": {items: []},
      "/api/spaces/7/agents": {organization: null, grants: [], can_manage: true},
    });
    let status = 503;
    let missing = false;
    await page.route('**/api/spaces', r => r.fulfill({status:503,json:{detail:'Unavailable'}}));
    await page.route('**/api/spaces/7', r => {
      if (r.request().method() === 'PATCH') space.archived = r.request().postDataJSON().archived;
      return r.fulfill({status,json:status === 200 ? space : {detail:'Unavailable',code:missing ? 'space_not_found' : undefined}});
    });
    const button = name => page.getByRole('button',{name,exact:true});
    const chat = base + '/#/w/7/c/' + conversation.id;
    await page.goto(chat);
    await button('重试').waitFor();
    assert.equal(page.url(), chat);
    status = 200;
    await button('重试').click();
    await page.getByText('项目已归档，仅可查看',{exact:true}).waitFor();
    await button('会话操作').click();
    assert.equal(await page.getByRole('menuitem',{name:'邀请智能体…'}).count(), 0);
    for (const name of ['重命名','新建会话']) {
      assert(await page.getByRole('menuitem',{name,exact:true}).isDisabled());
    }
    await page.keyboard.press('Escape');
    await layersClosed(page);
    await page.goto(base + '/#/w/7/settings/space');
    await button('恢复项目').click();
    await button('归档项目').click();
    await button('归档').click();
    await button('恢复项目').waitFor();
    assert.equal(space.archived,true);
    space.role = 'viewer';
    space.can_manage = false;
    await page.reload();
    await page.getByText(/空间成员（1\/8）/).waitFor();
    assert.equal(await button('恢复项目').count(), 0);
    // A generic proxy 404 does not confirm removal.
    status = 404;
    await page.reload();
    await button('重试').waitFor();
    missing = true;
    await button('重试').click();
    await page.waitForURL('**/#/');
    console.log(engine.name(),width,'archive and membership passed');
  } finally { await browser.close(); }
}
