import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { mockApi, conversation } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
for (const [engine, width] of [[webkit, 402], [chromium, 1280]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width,height:874},locale:'zh-CN',serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    await mockApi(page);
    const writes = [];
    await page.route('**/api/clip/url', route => {
      writes.push(route.request().postDataJSON());
      return route.fulfill(writes.length === 1 ? {status:503,json:{detail:'retry'}} :
        {status:201,json:{conversation_id:conversation.id}});
    });
    await page.route('**/api/clip/preview', route => route.fulfill({json:{
      title:'标题' + route.request().postDataJSON().url.slice(-1),char_count:1,image_count:0,
    }}));
    await page.goto(base + '/#/new');
    await page.getByText('剪藏网页',{exact:true}).click();
    await page.locator(".clip-options summary").click();
    for (const name of ['A','B','C']) {
      await page.locator('input[type=url]').fill('https://example.com/' + name);
      await page.getByText('解析预览',{exact:true}).click();
      await page.getByText('标题' + name,{exact:true}).waitFor();
      const title = page.getByPlaceholder('标题' + name);
      assert.equal(await title.inputValue(), name === 'C' ? '自定义' : '');
      if (name === 'B') await title.fill('自定义');
    }
    const save = page.getByText('抓取并归档',{exact:true});
    await save.click();
    await page.getByRole('alert').waitFor();
    await save.click();
    await page.waitForURL('**/#/c/' + conversation.id);
    assert.equal(writes[0].new_conversation_title,'自定义');
    assert(writes[0].request_id);
    assert.deepEqual(writes[0],writes[1]);
    console.log(engine.name(),width,'clip preview and retry passed');
  } finally { await browser.close(); }
}
