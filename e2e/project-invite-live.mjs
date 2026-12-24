// Creates a real project and five accounts. Run against a disposable local database.
import {chromium, webkit} from 'playwright';
import assert from 'node:assert/strict';
const base = new URL(process.env.BASE_URL);
assert.equal(base.hostname, '127.0.0.1');
assert.ok(process.env.TEST_ADMIN_PASSWORD);
const desktop = await chromium.launch();
const phone = await webkit.launch();
const stamp = Date.now();
const options = {locale:'zh-CN', serviceWorkers:'block'};
const page = process.env.PHONE_CREATOR ? await phone.newPage({...options,viewport:{width:390,height:850}}) : await desktop.newPage(options);
page.setDefaultTimeout(9000);
let creates = 0;
page.on('request', r => { if (r.method()==='POST' && r.url().endsWith('/invites')) creates++; });
try {
  const auth = await page.request.post(base.origin+'/api/auth/login',
    {data:{username:'admin',password:process.env.TEST_ADMIN_PASSWORD}});
  assert.ok(auth.ok());
  await page.goto(base.href);
  await page.locator('.space-switcher-btn:visible').first().click();
  await page.getByText('新建项目空间 / 外部协作组').click();
  await page.getByLabel('空间名称',{exact:true}).fill('P0-'+stamp);
  await page.getByRole('button',{name:'创建空间',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'邀请同事'});
  await dialog.waitFor();
  assert.equal(creates,0);
  assert.equal(await dialog.getByLabel('可用人数').inputValue(),'7');
  await dialog.getByLabel('可用人数').selectOption('5');
  await dialog.getByRole('checkbox').check();
  const response=page.waitForResponse(r=>r.url().endsWith('/invites') && r.request().method()==='POST');
  await dialog.getByText('生成邀请链接').click();
  const {url,invite} = await (await response).json();
  assert.equal(invite.include_signup,true);
  assert.equal(new URL(url).origin,base.origin);
  await dialog.getByText(/还可加入 5 人/).waitFor();
  await dialog.getByLabel('关闭').click();
  for (let i=0;i<5;i++) {
    const device=i%2===0 ? phone : desktop;
    const guest=await device.newPage({...options,viewport:{width:device===phone?390:1280,height:850}});
    guest.setDefaultTimeout(9000);
    await guest.goto(url);
    await guest.getByText('创建账号',{exact:true}).click();
    await guest.locator('input[autocomplete="new-password"]').nth(1).waitFor();
    await guest.getByLabel('用户名',{exact:true}).fill('join'+stamp+i);
    for(const input of await guest.locator('input[type="password"]').all()) await input.fill('test-only-'+stamp);
    await guest.locator('form.login-card button.primary').click();
    await guest.locator('.space-join-card').waitFor();
    assert.equal((await (await guest.request.get(base.origin+'/api/spaces')).json()).items.length,0);
    await guest.getByRole('button',{name:'加入项目空间'}).click();
    await guest.waitForURL('**/#/w/'+invite.space_id+'/');
    assert.equal((await (await guest.request.get(base.origin+'/api/spaces')).json()).items[0].id,invite.space_id);
    await guest.close();
    console.log(device===phone?'WebKit 390':'Chromium 1280',i+1,'registered and joined');
    if (!i) {
      await page.locator('.space-switcher-btn:visible').first().click();
      await page.getByText('邀请同事',{exact:true}).click();
      await dialog.getByText(/还可加入 4 人/).waitFor();
      await dialog.getByLabel('关闭').click();
    }
  }
  assert.equal(creates,1);
  const result = await (await page.request.get(base.origin+'/api/spaces/'+invite.space_id)).json();
  assert.equal(result.member_count,6);
  assert.equal(result.invites[0].state,'used');
  console.log('PASS one link, five registrations, five explicit joins');
} finally {
  await phone.close();
  await desktop.close();
}
