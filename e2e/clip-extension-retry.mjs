import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

// Run the shared save twice, keeping only what is written to browser session storage.
const source = readFileSync(new URL('../extensions/chrome-clipper/save.js',import.meta.url),'utf8');
const requests = [];
let attempt = 0;
const context = {
  chrome:{}, Blob, URL, crypto, TextEncoder, AbortSignal,
  fetch:async (url, init) => {
    const path = new URL(url).pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({path,body});
    if (path.endsWith('/conversations')) return Response.json({id:'conv_1'});
    if (path.endsWith('/upload')) return Response.json({attachment_id:'att_1'});
    if (!attempt) throw new TypeError('Response lost');
    return Response.json({conversation_id:'conv_1',web_url:'https://example.org/#/w/7/c/conv_1'});
  },
};
const clip = await runInNewContext(source + `
  fetchImage = async () => ({mime:'image/png', blob:new Blob(['image'])});
  ({ newPass, run:(pass, save) => runClip({
    config:{serverUrl:'https://example.org',token:'test'}, pass, save, report(){},
    form:{url:'https://example.net/',title:'Example',newTitle:'Example',markdown:'Body',selection:'',
      convId:null,shot:null,images:[{url:'https://example.net/a.png'}]},
  }) });
`,context);
let stored = JSON.stringify(clip.newPass());
for (; attempt < 2; attempt++) {
  const pass = JSON.parse(stored);
  const saving = clip.run(pass, () => { stored = JSON.stringify(pass); });
  if (!attempt) await assert.rejects(saving,/连不上 Convault/);
  else assert.equal((await saving).link,'https://example.org/#/w/7/c/conv_1');
}
assert.equal(requests.filter(r => r.path.endsWith('/upload')).length,1);
assert.equal(requests.filter(r => r.path === '/api/clip/conversations').length,1);
const writes = requests.filter(r => r.path === '/api/clip/content');
assert.equal(writes.length,2);
assert(writes[0].body.request_id);
assert.deepEqual(writes[0].body,writes[1].body);
console.log('extension retry and project link passed');
