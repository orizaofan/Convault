// A branch, a deleted base and a non-image base. Same names force the viewer to use IDs.
import { conversation, conversationResponses, file, list, message } from './conversation-fixture.mjs';

export function revisionRoutes() {
  const conv = { ...conversation, title: '封面修订', last_seq: 7, message_count: 6, attachment_count: 6 };
  const versions = [null, 1, 1, 3, 4, 5, 6].map((base, i) => {
    const version = i + 1;
    const attachment_id = 'rev' + version;
    if (version === 4) return { version, attachment_id, available: false, reason: 'deleted' };
    const pdf = version === 6;
    const mime = pdf ? 'application/pdf' : 'image/png';
    return {
      ...file, id: attachment_id, attachment_id, version, available: true, seq: version,
      message_id: 'note_' + version, message_seq: version, sha256: String(version).repeat(64),
      original_name: pdf ? '封面.pdf' : '封面.png', detected_mime: mime, mime, text_preview: false,
      preview: pdf ? 'pdf' : 'image', previewable_image: !pdf, kind: pdf ? 'document' : 'image',
      image_width: 32, image_height: 32, role: base ? 'generated' : 'original',
      revises_attachment_id: base ? 'rev' + base : null, based_on_version: base,
      based_on_available: base !== 4, based_on_older: version === 3, change_note: 'note-' + version,
    };
  });
  const files = versions.filter(v => v.available);
  const messages = files.map(v => ({ ...message, id: v.message_id, seq: v.seq, text: '', attachments: [v] }));
  const routes = { ...conversationResponses(conv, messages, files), '/api/conversations': list([conv]) };
  for (const v of files) {
    routes['/api/attachments/' + v.id] = v;
    routes['/api/attachments/' + v.id + '/revisions'] = {
      conversation_id: conv.id, attachment_id: v.id, linked: true, latest_attachment_id: 'rev7', versions,
    };
  }
  return routes;
}

export async function checkCompare() {
  const one = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const check = (ok, name) => { if (!ok) throw Error(name); };
  async function until(test, name) {
    for (let i = 0; i < 120 && !test(); i++) await new Promise(resolve => requestAnimationFrame(resolve));
    check(test(), name);
  }
  // Exercise the server download URL without replacing it with an IndexedDB blob.
  localStorage.setItem('convault.local-cache-prefs.u1', JSON.stringify({ autoCacheMediaMaxMb: 0 }));
  const phone = matchMedia('(max-width: 760px), (pointer: coarse) and (max-height: 500px)').matches;
  const firstImage = n => one('.viewer-pane img')?.src.endsWith('/rev' + n + '/view');
  const toggle = () => one('.viewer-actions button[aria-pressed]');
  const other = () => one('.viewer-info > label.field select');
  const version = n => all('button.viewer-version').find(b => b.textContent.includes('note-' + n));
  const current = n => one('.viewer-note')?.textContent === 'note-' + n;
  const switchTo = async n => {
    version(n).click();
    await until(() => current(n) && !other() && !one('.viewer-pane figcaption'), 'leave comparison for v' + n);
  };
  const compareWith = async n => {
    const announced = toggle().textContent;
    toggle().click();
    await until(other, 'open comparison');
    check(other().value === 'rev' + n, 'expected v' + n + ', got ' + other().value);
    check(announced.includes(String(n)), 'compare action must name the target version');
    check([...other().options].every(o => !['rev4', 'rev6'].includes(o.value)), 'ineligible comparison');
    check(all('.viewer-pane').length === (phone ? 1 : 2), 'pane count');
  };
  await until(() => one('.conv-item'), 'conversation');
  one('.conv-item').click();
  await until(() => one('#att-rev3 .thumb'), 'branch');
  one('#att-rev3 .thumb').click();
  await until(toggle, 'compare action');
  await compareWith(1);
  check(firstImage(phone ? 3 : 1), 'expected image on opening comparison');
  other().value = 'rev2';
  other().dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => phone ? one('.viewer-switch button')?.textContent.includes('2') : firstImage(2), 'manual comparison');
  await switchTo(2);
  await compareWith(1);
  await switchTo(5);
  check(/已删除|deleted/.test(one('.viewer-base')?.textContent ?? ''), 'deleted base warning');
  await compareWith(3);
  await switchTo(7);
  await compareWith(5);
  await switchTo(3);
  await compareWith(1);
  if (phone) {
    one('.viewer-switch button').click();
    await until(() => current(1) && other().value === 'rev3', 'active side and actions');
    check(one('.viewer-switch button[aria-pressed=true]').textContent.includes('1'), 'selected tab');
    check(firstImage(1), 'selected image');
    toggle().click();
    await until(() => !other() && current(1), 'keep visible version on exit');
  } else await switchTo(1);
  await compareWith(2);
  check(firstImage(1), 'comparing an original must keep it selected');
  toggle().click();
  await until(() => !other() && current(1), 'exit comparison of original');
  check(version(1).getAttribute('aria-current') === 'true', 'selected revision');
  check(one('.viewer-info a[download]').href.endsWith('/rev1/content'), 'download selected revision');
  check(document.documentElement.scrollWidth <= innerWidth + 1, 'viewer overflow');
  one('.viewer-locate').click();
  await until(() => !one('.viewer') && one('#att-rev1.att-highlight'), 'locate base in its own message');
  check(!one('#att-rev3.att-highlight'), 'opener must not be highlighted');

  // Only the synthetic API in the test harness handles this confirmation. No server or account is involved.
  await until(() => !history.state?.cvLayer, 'preview dismissal');
  one('#att-rev3 .thumb').click();
  await until(toggle, 'reopen');
  await compareWith(1);
  if (phone) {
    one('.viewer-switch button').click();
    await until(() => current(1), 'active side before deletion');
  } else await switchTo(1);
  one('.viewer-info button.danger').click();
  await until(() => one('.dialog-confirm'), 'confirm selected version');
  one('.dialog-confirm').click();
  await until(() => !one('.viewer') && !one('.dialog-confirm'), 'dismiss after deletion');
}
