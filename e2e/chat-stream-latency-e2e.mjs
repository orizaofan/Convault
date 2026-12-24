// A continuous stream used to postpone the first incremental fetch until the room went quiet.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import { mockApi, prefix, message } from "./conversation-fixture.mjs";

const base = process.env.BASE_URL ?? "http://127.0.0.1:5173";
for (const [engine,type] of Object.entries({chromium,webkit})) {
  const browser = await type.launch();
  try {
    const page = await browser.newPage({ locale:"zh-CN", serviceWorkers:"block" });
    await mockApi(page);
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() {
          super();
          window.feed = this;
          setTimeout(() => this.onopen?.(),0);
        }
        close() { if (window.feed === this) window.feed = null; }
      };
    });
    let latest = 1, reads = 0;
    await page.route("**"+prefix+"/messages?**", route => {
      const after = new URL(route.request().url()).searchParams.get("after_seq");
      if (after === null) return route.fallback();
      reads++;
      const items = [];
      for (let seq=Number(after)+1;seq<=latest;seq++) {
        items.push({...message,id:"burst-"+seq,seq,text:"shared update "+seq,attachments:[]});
      }
      return route.fulfill({json:{items,has_more:false}});
    });
    await page.goto(base+"/#/c/conv_mobile");
    await page.locator(".msg").first().waitFor({timeout:5000});
    await page.waitForFunction(()=>!!window.feed);
    await page.waitForTimeout(200);
    const start = Date.now();
    const first = page.getByText("shared update 2",{exact:true}).waitFor({state:"attached",timeout:4000}).then(()=>Date.now()-start);
    for (let seq=2;seq<=21;seq++) {
      latest=seq;
      await page.evaluate(seq=>window.feed.dispatchEvent(new MessageEvent("change",{
        data:JSON.stringify({kind:"message",action:"posted",conversation_id:"conv_mobile",seq}),
      })),latest);
      await page.waitForTimeout(50);
    }
    await page.getByText("shared update 21",{exact:true}).waitFor({state:"attached",timeout:4000});
    const ms=await first;
    console.log(engine,"first message (ms)",ms,"incremental reads",reads);
    assert.equal(await page.getByText(/^shared update \d+$/).count(),20);
    assert.ok(ms<800,"the first update should arrive while new messages are still streaming");
    assert.ok(reads <= 8,"batch nearby notifications");

    // An edit fetch can return before the scheduled batch. It must not move
    // the read cursor past a posted message that hasn't been fetched yet.
    latest=23;
    await page.evaluate(()=>{
      for (const [action,seq] of [["posted",22],["edited",23]]) {
        window.feed.dispatchEvent(new MessageEvent("change",{
          data:JSON.stringify({kind:"message",action,conversation_id:"conv_mobile",seq}),
        }));
      }
    });
    for (const seq of [22,23]) {
      await page.getByText("shared update "+seq,{exact:true}).waitFor({state:"attached",timeout:2500});
    }
  } finally { await browser.close(); }
}
