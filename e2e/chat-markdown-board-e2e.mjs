// Run on a production frontend build with BASE_URL set. All API traffic is synthetic.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, file, layersClosed, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const chat = base + '/#/c/' + conversation.id;
const room = 'https://excalidraw.com/#room=demo_room,sample-Key';
const snapshot = 'https://excalidraw.com/#json=demo_id,other_key';
const short = '结论 **先试点**，见 [评审](https://example.org/review)。';
const diagram = 'flowchart LR\n  A[提交申请] --> B{材料齐全?}\n  B -->|是| C[业务复核]';
const long = [
  '## 审批流程评审', short, '日志 a_b_c · 2 * 3 * 4', '1. 单条补充', '',
  '| 环节 | 负责人 | 判断条件 | 通过后 | 退回后 | 备注 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| 初审 | 客户经理 | 材料是否齐全 | 业务复核 | 补全附件 | 保留原件 |',
  '', '> 先确认材料范围，再开始复核。', '', '```mermaid', diagram, '```',
  '1. 检查附件', '2. 核对结果', '`a_b_c`', '参考 https://example.org/path。',
  '<img src="https://example.org/never.png">', '[不要跳转](javascript:void(0))',
  '![示例](https://example.org/example.png)', '# ',
].join('\n');
const button = (p, name) => p.getByRole('button', { name, exact: true });
const shot = async (p, name) => {
  if (process.env.SHOTS_DIR) await p.screenshot({animations:'disabled',path: process.env.SHOTS_DIR + '/chat-' + p.viewportSize().width + '-' + name + '.png'});
};
for (const [engine,width] of [[webkit,320],[webkit,402],[chromium,1280]]) {
  const browser = await engine.launch();
  const phone = width < 500;
  const page = await browser.newPage({viewport:{width,height:874},isMobile:phone,hasTouch:phone,locale:'zh-CN',serviceWorkers:'block'});
  const errors=[], external=[], posts=[];
  page.setDefaultTimeout(4500);
  let reloading = false;
  const reload = async () => {
    reloading = true;
    try { await page.reload(); } finally { reloading = false; }
  };
  // WebKit can report an aborted poll as an access-control error during navigation.
  page.on('pageerror', e => {
    const cancelled = reloading && engine === webkit && e.message.includes('/api/') &&
      e.message.endsWith('due to access control checks.');
    if (!cancelled) errors.push(e.message);
  });
  await page.route('**/*', r=>{
    const url=new URL(r.request().url());
    if (url.origin===new URL(base).origin) return r.continue();
    external.push(url.hostname);
    return r.abort();
  });
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText: async t=>{window.lastCopy=t;}}});
  });
  const conv = {...conversation,title:'审批流程讨论',last_seq:3,message_count:3,attachment_count:0};
  const make = (seq,text) => ({...message,id:'msg'+seq,seq,text,attachments:[]});
  const messages=[make(1,'普通文本 a_b_c\n1. 原样保留'),make(2,short),
    {...make(3,long),source:{kind:'agent',token_name:'流程助手',token_id:'analyzer'}}];
  const md={...file,original_name:'check.md',message_id:'msg1',conversation_title:conv.title,detected_mime:'text/markdown'};
  await mockApi(page,{...conversationResponses(conv,messages,[md]),'/api/conversations':list([conv]),
    [prefix+'/schedules']:list([]),['/api/attachments/'+md.id]:md,
    ['/api/attachments/'+md.id+'/revisions']:{linked:false,latest_attachment_id:md.id,
      versions:[{...md,attachment_id:md.id,version:1,available:true,role:'original',seq:1}]}});
  await page.route('**/api/attachments/att_mobile/text*',r=>r.fulfill({contentType:'text/plain',body:'# 文档标题\n\n*斜体*\n\n<img src="https://example.org/demo.png">'}));
  await page.route('**/api/messages/msg5/pin',r=>{
    messages[4]={...messages[4],pinned:r.request().postDataJSON().pinned};
    return r.fulfill({json:messages[4]});
  });
  await page.route('**'+prefix+'/pins',r=>r.fulfill({json:list(messages.filter(m=>m.pinned))}));
  await page.route('**'+prefix+'/boards*',r=>{
    const before = new URL(r.request().url()).searchParams.get('before_seq');
    const matches = messages.filter(m=>m.text.endsWith(' "Excalidraw")') && (!before || m.seq<Number(before))).reverse();
    return r.fulfill({json:{items:matches.slice(0,1),has_more:matches.length>1}});
  });
  let failNext=false;
  await page.route('**'+prefix+'/messages*',r=>{
    if (r.request().method()!=='POST') return r.fallback();
    const data=r.request().postDataJSON();
    posts.push(data);
    if (failNext) {
      failNext=false;
      return r.fulfill({status:503,json:{detail:'temporary failure'}});
    }
    const row=make(++conv.last_seq,data.text);
    messages.push(row);
    conv.message_count++;
    return r.fulfill({status:201,json:row});
  });
  const input=page.locator('.composer-box textarea');
  const checkWidth=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1 &&
    document.querySelector('.composer-box').scrollWidth<=document.querySelector('.composer-box').clientWidth+1));
  const menu=async (msg,name)=>{
    await msg.evaluate(el=>el.scrollIntoView({block:'center'}));
    if(phone) {
      if (!await msg.evaluate(el=>el.classList.contains('actions-open'))) await msg.locator('.msg-text').click({position:{x:5,y:6}});
    } else await msg.hover();
    await msg.locator('.msg-actions .menu-btn').click();
    await page.getByRole('menuitem',{name,exact:true}).click();
  };
  try {
    await page.goto(chat);
    await input.waitFor();
    const row=page.locator('#msg-3');
    assert.equal(await page.locator('#msg-1 .md-rendered').count(),0);
    assert.equal(await page.locator('#msg-2 strong').innerText(),'先试点');
    await row.locator('.msg-fold.is-closed').waitFor();
    for (const colorScheme of ['dark', 'light']) {
      await page.emulateMedia({colorScheme});
      const bubble = await row.locator('.bubble').evaluate(el => {
        const css = getComputedStyle(el);
        return { background: css.backgroundColor, canvas: getComputedStyle(document.body).backgroundColor,
          padding: parseFloat(css.paddingLeft) };
      });
      // Agents write on the page itself; the folded text still fades into an opaque canvas.
      assert.equal(bubble.background, bubble.canvas, 'Agent text sits on the conversation');
      assert.equal(bubble.padding, 0, 'Agent text lines up with the name above it');
    }
    await row.locator('.msg-fold-toggle').click();
    assert.equal(await row.locator('h2').innerText(),'审批流程评审');
    assert.equal(await row.locator('ol li').count(),2);
    assert.equal(await row.locator('.md-rendered img,.md-rendered script,.md-rendered em,a[href^="javascript:"]').count(),0);
    assert.equal(await row.locator('.md-table td').count(),6);
    assert.equal(await row.locator('.msg-link').first().getAttribute('href'),'https://example.org/path');
    assert.match(await row.locator('.md-rendered').first().innerText(),/1\. 单条补充/);
    if(phone) assert.ok(await row.locator('.md-table-wrap').evaluate(el=>el.scrollWidth>el.clientWidth));
    await checkWidth();
    await row.locator('h2').scrollIntoViewIfNeeded();
    await shot(page,'markdown');
    await button(row,'复制 Mermaid 流程图').click();
    assert.equal(await page.evaluate(()=>window.lastCopy),diagram);
    await menu(row,'复制文字');
    assert.equal(await page.evaluate(()=>window.lastCopy),long);
    const self=page.locator('#msg-2');
    await menu(self,'查看消息原文');
    assert.equal(await self.locator('.msg-text').textContent(),short);
    await menu(self,'显示 Markdown 排版');
    await self.locator('strong').waitFor();
    async function openBoard() {
      if(phone) {
        await button(page,'会话操作').click();
        await page.getByRole('menuitem',{name:'白板',exact:true}).click();
      } else await button(page.locator('.conv-view-switch'),'白板').click();
    }
    assert.equal(await page.locator('.composer-box button:not(.attach):not(.attach-video):not(.mic-btn):not(.send)').count(),0);
    await input.fill('reader@example.org');
    assert.equal(await page.locator('.mention-menu').count(),0);
    await button(page,'会话操作').click();
    await page.getByRole('menuitem',{name:'剪藏网页链接',exact:true}).click();
    const clip=page.getByRole('dialog',{name:'剪藏网页到 Convault'});
    await button(clip,'关闭').click();
    assert.equal(await input.inputValue(),'reader@example.org');
    await input.fill('');
    if(!phone) {
      await self.hover();
      await self.locator('strong').evaluate(el=>getSelection().selectAllChildren(el));
      await button(self,'复制选中文字').click();
      assert.equal(await page.evaluate(()=>window.lastCopy),'先试点');
      await page.evaluate(()=>getSelection().removeAllRanges());
      await self.hover();
      await self.locator('.quote-btn').click();
      await page.locator('.quote-chip').waitFor();
    }
    await input.fill('待补充的流程说明');
    await openBoard();
    await page.waitForURL(chat+'/boards');
    await button(page.locator('.drawing-bar'),'外部白板').click();
    const externalLink=page.locator('.boards-view a.btn');
    assert.equal(await externalLink.getAttribute('target'),'_blank');
    assert.equal(await externalLink.getAttribute('href'),'https://excalidraw.com/');
    await button(page,'返回白板').click();
    if(phone) await page.locator('.mobile-back').click();
    else await button(page.locator('.drawing-bar'),'返回对话').click();
    await input.waitFor();
    assert.equal(await input.inputValue(),'待补充的流程说明');
    if(!phone) await page.locator('.quote-chip-rm').click();
    for(const u of ['https://excalidraw.com/','https://excalidraw.com.example.org/#room=a,b','https://excalidraw.com/#room=broken','https://www.tldraw.com/r/demo']){
      await input.fill(u);
      await button(page,'剪藏到当前会话').waitFor();
      assert.equal(await page.locator('.board-shortcut').count(),0);
    }
    await input.fill('我的图 '+room);
    assert.equal(await page.locator('.board-shortcut').count(),0);
    await input.fill(room);
    await button(page,'作为白板发送').click();
    const dialog=page.locator('.board-dialog[open]');
    await dialog.waitFor();
    await button(dialog,'取消').click();
    assert.equal(posts.length,0);
    assert.equal(await input.inputValue(),room);
    await button(page,'发送').click();
    await page.locator('#msg-4 .msg-link').waitFor();
    assert.equal(posts[0].text,room);
    await input.fill(room);
    await button(page,'作为白板发送').click();
    const label='审批流程 [新版]';
    await dialog.locator('input').fill(label);
    await shot(page,'confirm');
    failNext=true;
    await button(dialog,'发送白板').click();
    await button(page,'作为白板发送').click();
    assert.equal(await dialog.locator('input').inputValue(),label);
    await button(dialog,'发送白板').click();
    await page.locator('#msg-5 .board-card').waitFor();
    assert.equal(posts[1].client_message_id,posts[2].client_message_id);
    assert.notEqual(posts[0].client_message_id,posts[1].client_message_id);
    await input.fill(snapshot);
    await button(page,'作为白板发送').click();
    await button(dialog,'发送白板').click();
    await page.locator('#msg-6 .board-card').waitFor();
    await page.waitForLoadState('networkidle');
    await reload();
    await page.locator('#msg-6 .board-card').waitFor();
    await checkWidth();
    assert.equal(await page.locator('#msg-4 .msg-link').getAttribute('href'),room);
    assert.equal(await page.locator('.board-card').count(),2);
    assert.equal(await page.locator('#msg-5 .board-card strong').innerText(),label);
    assert.equal(await page.locator('#msg-5 .board-card').getAttribute('href'),room);
    assert.match(await page.locator('#msg-6 .board-card').innerText(),/只读快照/);
    await shot(page,'boards');
    await input.fill('补充意见');
    await openBoard();
    await page.waitForURL(chat+'/boards');
    await button(page.locator('.drawing-bar'),'外部白板').click();
    const view=page.locator('.boards-view');
    await button(view,'加载更多').click();
    await view.locator('.board-card').nth(1).waitFor();
    assert.equal(await view.locator('.board-card').count(),2);
    assert.equal(await view.locator('.board-card').last().getAttribute('href'),room);
    await shot(page,'view');
    await view.getByRole('button',{name:'查看原消息 #5'}).click();
    await input.waitFor();
    assert.equal(await input.inputValue(),'补充意见');
    await input.fill('');
    if(!phone) {
      await menu(page.locator('#msg-5'),'置顶');
      await page.locator('.context-toggle').click();
      const pin=page.locator('a.pin-text');
      assert.equal(await pin.getAttribute('href'),room);
      assert.ok((await pin.innerText()).includes(label));
      await page.locator('.context-toggle').click();
    }
    messages[0].attachments=[md];
    messages[2].work={kind:'result',work_item_id:'wi_test',round:1};
    messages[1].text='## 标题\n'+'日志\n'.repeat(610);
    await page.waitForLoadState('networkidle');
    await reload();
    await row.locator('.clamp.closed .md-table').waitFor({state:'attached'});
    await row.locator('.clamp-toggle').click();
    assert.equal(await row.locator('.md-table td').count(),6);
    await self.locator('.msg-source-hint').waitFor();
    await button(page,'预览 check.md').first().click();
    const viewer=page.locator('.viewer');
    assert.equal(await viewer.locator('.md-rendered h1').innerText(),'文档标题');
    assert.equal(await viewer.locator('.md-rendered em').innerText(),'斜体');
    assert.equal(await viewer.locator('.md-rendered img').count(),0);
    await button(viewer,'原文').click();
    assert.match(await viewer.locator('.text-preview-scroll').innerText(),/\*斜体\*/);
    await page.keyboard.press('Escape');
    await viewer.waitFor({state:'hidden'});
    messages[1].text=short;
    await layersClosed(page);
    await page.goto(base+'/#/settings/appearance');
    await page.locator('input[name=rawMessages]').last().evaluate(el=>el.click());
    await page.goto(chat);
    await input.waitFor();
    await page.waitForLoadState('networkidle');
    await reload();
    await self.waitFor();
    assert.equal(await self.locator('.msg-text').textContent(),short);
    await menu(self,'显示 Markdown 排版');
    await self.locator('strong').waitFor();
    assert.deepEqual(errors,[]);
    assert.deepEqual(external,[]);
    console.log('PASS',engine.name(),width,'Markdown, copy, source, preferences, card selection, retry and reload');
  } catch(error) {
    await shot(page,'error');
    console.error(errors,external);
    throw error;
  } finally {await browser.close();}
}
