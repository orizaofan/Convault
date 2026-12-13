import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { mockApi } from './conversation-fixture.mjs';

for (const [engine,width] of [[webkit,402],[chromium,1280]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width,height:874},locale:'zh-CN',serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const space = {id:7,name:'项目',status:'active',role:'member',archived:false,can_manage:false,members:[],invites:[],max_members:8,member_count:2};
    const items = ['A','B','C'].map((name,i)=>({agent_id:name,name,mine:i!==1,has_webhook:i!==2,accepting_work:true}));
    await mockApi(page,{
      '/api/spaces':{items:[space]},'/api/spaces/7':space,'/api/organizations':{items:[]},
      '/api/spaces/7/participants':{items},'/api/agents':{items:[]},
      '/api/spaces/7/agents':{organization:null,grants:[],can_manage:false},
    });
    await page.route('**/api/spaces/7/participants/A/wake',r=>r.fulfill({json:{ok:true,status:202}}));
    await page.goto((process.env.BASE_URL || 'http://localhost:56123')+'/#/w/7/settings/space');
    const wake = page.getByRole('button',{name:'立即唤醒'});
    await wake.waitFor();
    assert.equal(await wake.count(),1);
    const mine = page.locator('.space-bot').filter({hasText:'管理智能体'});
    assert.equal(await mine.count(), 2);
    for (const card of await mine.all()) await card.locator('summary').click();
    await mine.first().getByText('沿用个人 Webhook').waitFor();
    await mine.last().getByText('原连接未配置 Webhook').waitFor();
    assert.equal(await page.locator('.space-bot').nth(1).getByText('管理智能体').count(), 0);
    await wake.click();
    await page.getByText(/HTTP 202/).waitFor();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    console.log(engine.name(),width,'passed');
  } finally { await browser.close(); }
}
