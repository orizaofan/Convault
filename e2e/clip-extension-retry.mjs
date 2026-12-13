import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

// Reload the popup between attempts, keeping only browser session storage.
const source = readFileSync(new URL('../extensions/chrome-clipper/popup.js',import.meta.url),'utf8');
const stored = {};
const session = {
  get:key => ({[key]:stored[key]}),
  set:values => Object.assign(stored,structuredClone(values)),
  remove:key => delete stored[key],
};
const requests = [];
for (let attempt = 0; attempt < 2; attempt++) {
  const elements = {};
  const element = id => elements[id] ??= {value:'',classList:{add(){}, remove(){}}};
  element('conv-select').value = '__new__';
  element('clip-images').checked = true;
  const context = {
    document:{getElementById:element}, chrome:{storage:{session,local:{set(){}}}},
    Blob, URL, crypto, TextEncoder,
    fetch:async (url, init) => {
      const path = new URL(url).pathname;
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
      requests.push({path,body});
      if (path.endsWith('/conversations')) return Response.json({id:'conv_1'});
      if (path.endsWith('/upload')) return Response.json({attachment_id:'att_1'});
      if (!attempt) throw new Error('Response lost');
      return Response.json({conversation_id:'conv_1',web_url:'https://example.org/#/w/7/c/conv_1'});
    },
  };
  await runInNewContext(source.replace(/init\(\);\s*$/, '') + `
    state.serverUrl = 'https://example.org';
    state.extracted = {url:'https://example.net/',title:'Example',markdown:'Body',
      images:[{url:'https://example.net/a.png'}]};
    fetchImageBytesInTab = async () => ({mime:'image/png', blob:new Blob()});
    performClip();
  `,context);
  if (attempt) assert.equal(element('open-conv-link').href,'https://example.org/#/w/7/c/conv_1');
}
assert.equal(requests.filter(r => r.path.endsWith('/upload')).length,1);
for (const path of ['/api/clip/conversations','/api/clip/content']) {
  const calls = requests.filter(r => r.path === path);
  assert.equal(calls.length,2);
  assert(calls[0].body.request_id);
  assert.deepEqual(calls[0].body,calls[1].body);
}
assert.deepEqual(Object.keys(stored),[]);
console.log('extension retry and project link passed');
