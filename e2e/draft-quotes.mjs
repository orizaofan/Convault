// Same-named files deliberately have different IDs. No real accounts or writes.
import { conversation, conversationResponses, file, list, message, prefix } from './conversation-fixture.mjs';

export function draftRoutes() {
  const conv = { ...conversation, last_seq: 36, message_count: 36, attachment_count: 3 };
  const files = ['earlier', 'selected', 'another'].map((id, i) => ({
    ...file, id: 'att_' + id, original_name: i === 2 ? '说明.txt' : '周报.txt',
    message_seq: i === 2 ? 2 : 1, message_id: i === 2 ? 'note_2' : 'note_1',
  }));
  const messages = Array.from({ length: 36 }, (_, i) => ({
    ...message, id: 'note_' + (i + 1), seq: i + 1, text: i < 2 ? '' : '接着核对第 ' + (i + 1) + ' 条记录',
    attachments: i === 0 ? files.slice(0, 2) : i === 1 ? files.slice(2) : [],
  }));
  return {
    ...conversationResponses(conv, messages, files), '/api/conversations': list([conv]),
    [prefix + '/executors']: { executors: [{ name: '核对员', token_id: 'bot_1', has_access: true,
      permissions: ['read', 'execute_work'], presence: 'polling', last_poll_at: new Date().toISOString() }] },
  };
}

export async function checkDraftQuotes() {
  const one = selector => document.querySelector(selector);
  const check = (ok, name) => { if (!ok) throw Error(name); };
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  async function until(test, name) {
    for (let i = 0; i < 90 && !test(); i++) await frame();
    check(test(), name);
  }
  one('.conv-item').click();
  await until(() => one('#msg-36 .quote-btn'), 'conversation');
  const quote = async seq => { one('#msg-' + seq + ' .quote-btn').click(); await frame(); };
  const editor = one('.composer textarea'), stream = one('.stream');
  const input = value => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor, value);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  };
  await quote(1);
  const material = one('.quote-material');
  material.value = 'att_selected';
  material.dispatchEvent(new Event('change', { bubbles: true }));
  await frame();
  await quote(1);
  check(one('.quote-material').value === 'att_selected', 'repeat silently changed assignment material');
  check(document.querySelectorAll('.quote-chip').length === 1, 'repeat duplicated quote');
  check(one('.quote-chip-text').textContent === '周报.txt', 'wrong selected file preview');
  await quote(2);
  one('.quote-bar-title[aria-expanded=false]')?.click();
  await frame();
  const second = one('[data-quote-id=note_2]');
  check(second.querySelector('.quote-chip-text').textContent === '说明.txt', 'attachment-only quote lost name');
  second.querySelector('button.primary-source').click();
  await frame();
  check(one('.quote-chip') === second && one('.quote-material').value === 'att_selected', 'promotion lost file');
  const chosen = one('[data-quote-id=note_1]');
  if (chosen.clientWidth) {
    check(chosen.scrollWidth <= chosen.clientWidth + 1, 'clipped assignment controls');
    check(chosen.querySelector('.quote-chip-jump').clientWidth >= 42, 'quote jump untappable');
  }
  input('按第一个版本核对');
  await frame();
  editor.focus();
  editor.setSelectionRange(1, 4);
  stream.scrollTop = Math.floor((stream.scrollHeight - stream.clientHeight) * 0.8);
  await frame();
  const top = stream.scrollTop;
  chosen.querySelector('.quote-chip-jump').click();
  await until(() => one('#att-att_selected.att-highlight'), 'wrong same-name attachment highlighted');
  await frame();
  const distance = top - stream.scrollTop;
  second.querySelector('.quote-chip-jump').click();
  await until(() => one('#att-att_another.att-highlight'), 'second detour');
  editor.blur();
  one('.return-draft').click();
  await frame();
  check(Math.abs(stream.scrollTop - top) <= 2, 'reading position changed');
  check(!one('.return-draft') && !one('.att-highlight'), 'return state leaked');
  check(document.activeElement === editor && editor.value === '按第一个版本核对' &&
    editor.selectionStart === 1 && editor.selectionEnd === 4, 'lost draft, selection or focus');
  second.querySelector('.quote-chip-jump').click();
  await until(() => one('.return-draft'), 'another trip');
  input('只处理选好的文件');
  await frame();
  editor.setSelectionRange(6, 6);
  one('.return-draft').click();
  await frame();
  check(editor.selectionStart === 6 && editor.selectionEnd === 6, 'older selection replaced new edit');
  second.querySelector('.quote-chip-rm').click();
  await frame();
  one('.quote-bar .btn').click();
  await until(() => one('.mention-menu [role=option]'), 'agent option');
  one('.mention-menu [role=option]').click();
  await until(() => one('.send.assign-send:not(:disabled)'), 'assign action');
  one('.send.assign-send').click();
  await until(() => one('.delivery-issue[role=alert]'), 'missing failed assignment notice');
  // The notice can be painted before the failed text is back in the composer.
  await until(() => one('.quote-material')?.value === 'att_selected' && editor.value === '只处理选好的文件' &&
    one('.send.assign-send:not(:disabled)'), 'retry did not preserve material and draft');
  return distance;
}
