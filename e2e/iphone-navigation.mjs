// Run against the real sidebar with the app's bundled script and a stub WKScriptMessageHandler.
// Only mount on a test page with the synthetic conversation fixture.
import { readFileSync } from 'node:fs';

export const navigationAssets = ['js', 'css'].map(suffix =>
  readFileSync(new URL('../ios/App/PhoneNavigation.' + suffix, import.meta.url), 'utf8'));

export async function checkNavigation([source, styles, native = true]) {
  const one = s => document.querySelector(s);
  const check = (ok, description) => { if (!ok) throw Error(description); };
  let state, recents, thread, lastThreadEvent;
  async function until(test, name) {
    // A frame count gives lazy routes less time on faster displays.
    const deadline = performance.now() + 5000;
    while (!test() && performance.now() < deadline) await new Promise(resolve => requestAnimationFrame(resolve));
    check(test(), name + ' / ' + JSON.stringify(state));
  }
  let tasksPage = null;
  const mode = expected => until(() => state?.mode === expected, expected);
  Object.defineProperty(window, 'webkit', { configurable: true, value: {
    messageHandlers: { cvNavigation: { postMessage: s => {
      if (!s.event) state = s;
      if (s.event === 'recents') recents = s.rows;
      if (s.event === 'thread') thread = s;
      if (['thread','threadLoading','threadVisible','threadFailed'].includes(s.event)) lastThreadEvent = s;
      if (s.event === 'taskPage') tasksPage = s.rows;
    } } },
  } });
  // Only the isolated test copy can receive our synthetic touch lists.
  // No test switches are installed in the WKWebView.
  const fixture = source.replaceAll('event.isTrusted', '(event.isTrusted || event.testFinger === true)');
  // A partial deploy can serve new markup alongside a stale stylesheet.
  // The app must leave web controls visible until the layout matches.
  const staleCSS = native && innerWidth === 402;
  if (staleCSS) document.documentElement.style.setProperty('--cv-phone-layout', '0');
  new Function('documentID', 'styles', 'nativeSettings', fixture)('fixture', styles, native);
  function drag(el, dx, dy = 0, finish = 'commit', x = 130) {
    const emit = (type, delta) => {
      const finger = {identifier:7, clientX:x+delta, clientY:240+(type === 'touchstart' ? 0 : dy)};
      const event = new Event(type, {bubbles:true, cancelable:true});
      Object.assign(event, {testFinger:true, changedTouches:[finger], touches:type === 'touchend' ? [] : [finger]});
      el.dispatchEvent(event);
    };
    emit('touchstart', 0);
    if (finish === 'editor-blur') one('.composer textarea').blur();
    emit('touchmove', dx);
    if (finish === 'window-blur') window.dispatchEvent(new Event('blur'));
    if (finish.startsWith('keyboard') || finish === 'rotate') {
      const key = finish.startsWith('keyboard') ? 'innerHeight' : 'innerWidth';
      const original = Object.getOwnPropertyDescriptor(window, key);
      try {
        Object.defineProperty(window, key, {configurable:true, value:window[key] - 78});
        window.dispatchEvent(new Event('resize'));
      } finally {
        if (original) Object.defineProperty(window, key, original);
        else delete window[key];
      }
    }
    if (finish === 'keyboard-hidden') document.dispatchEvent(new Event('visibilitychange'));
    emit(finish.endsWith('cancel') ? 'touchcancel' : 'touchend', finish.endsWith('retreat') ? 0 : dx);
  }
  const nav = window.cvPhone;
  const act = (action, scope = 'personal') => nav.perform(action, scope, 'fixture');
  const html = document.documentElement;
  if (innerWidth === 1280) {
    await mode('legacy');
    check(!html.hasAttribute('data-cv-iphone'), 'wide layout changed');
    nav.dispose();
    return;
  }
  if (staleCSS) {
    await mode('legacy');
    check(!html.hasAttribute('data-cv-ui') && !act('create'), 'mismatched CSS enabled native controls');
    html.style.removeProperty('--cv-phone-layout');
    window.dispatchEvent(new Event('resize'));
  }
  await mode('chats');
  if (native) {
    await until(() => recents?.length, 'missing personal cache');
    const link = one('.sidebar .conv-list a.conv-item');
    const first = recents[0];
    const chatList = link.closest('[data-phone-list]');
    check(chatList.dataset.listState === 'ready', 'missing chat list state');
    check(!nav.waitingForList('fixture'), 'ready list treated as loading');
    chatList.dataset.listState = 'loading';
    check(nav.waitingForList('fixture') && !nav.waitingForList('stale'), 'pending sidebar status lost');
    chatList.dataset.listState = 'error';
    check(!nav.waitingForList('fixture'), 'error hidden by loading status');
    chatList.dataset.listState = 'ready';
    check(recents.length <= 40 && '#/c/' + first.id === link.getAttribute('href') &&
          first.title === link.querySelector('.conv-title').textContent.trim() &&
          recents.every(row => Object.keys(row).every(k => ['id','title','locked','messages','files'].includes(k))),
          'cache should contain only list metadata');
    check(!nav.openRecent(first.id, 'old') && !nav.openRecent('conv_missing', 'fixture') &&
          !nav.openRecent('../invalid', 'fixture'), 'unverified route accepted');
    const title = link.querySelector('.conv-title');
    const before = title.textContent;
    title.firstChild.nodeValue = '临时标题';
    await until(() => recents[0]?.title === '临时标题', 'title change ignored');
    const input = one('.sidebar > .search input[type=search]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    // Drive React's real filter. Hold the full list response until the bridge has
    // observed the cleared input with the previous search results still visible.
    const originalFetch = window.fetch;
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    let filtered = false, reloading = false;
    window.fetch = async (req, init) => {
      const url = new URL(req instanceof Request ? req.url : req, location.href);
      if (url.pathname === '/api/conversations') {
        if (url.searchParams.get('q') === 'filter') {
          const response = await originalFetch(req, init);
          const data = await response.json();
          data.items[0].title = '筛选结果';
          filtered = true;
          return Response.json(data);
        }
        if (filtered && !url.searchParams.has('q')) {
          reloading = true;
          await pending;
        }
      }
      return originalFetch(req, init);
    };
    try {
      const type = value => {
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      type('filter');
      await until(() => chatList.dataset.listState === 'filtered' && title.textContent === '筛选结果', 'filtered list');
      check(recents[0]?.title === '临时标题' && !nav.openRecent(first.id, 'fixture'), 'filtered list used');
      type('');
      await until(() => reloading && chatList.dataset.listState === 'loading', 'full list pending');
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      check(title.textContent === '筛选结果' && recents[0]?.title === '临时标题' && !nav.openRecent(first.id, 'fixture'),
            'stale search results cached while waiting for full list');
    } finally {
      window.fetch = originalFetch;
      release();
    }
    await until(() => chatList.dataset.listState === 'ready' && title.textContent === before, 'full list response');
    await until(() => recents[0]?.title === first.title, 'original list not restored');
  } else check(!recents, 'cache on fallback');
  const firstIdentity = state.profileRevision;
  if (native) {
    check(nav.profile(firstIdentity, 'fixture')?.name === 'mobile-reader', 'account mismatch');
    check(!nav.profile(firstIdentity, 'old'), 'identity returned to stale page');
    check(!JSON.stringify(state).includes('mobile-reader'), 'username in navigation events');
    const button = one('.mobile-account-btn');
    const original = button.getAttribute('aria-label');
    button.setAttribute('aria-label', 'User profile · 新文案');
    check(nav.profile(firstIdentity, 'fixture')?.name === 'mobile-reader', 'account depends on label');
    const sidebar = one('[data-phone-navigation]');
    sidebar.dataset.accountName = '第二位用户' + '文'.repeat(70);
    await until(() => state.profileRevision !== firstIdentity, 'account changed');
    check(!nav.profile(firstIdentity, 'fixture'), 'stale account thumbnail');
    const nextIdentity = state.profileRevision;
    check(nav.profile(nextIdentity, 'fixture')?.name.startsWith('第二位用户'), 'long account name');
    const avatar = document.createElement('img');
    avatar.className = 'user-avatar-img';
    button.querySelector('.account-avatar').append(avatar);
    await until(() => state.profileRevision !== nextIdentity, 'new thumbnail');
    const withPhoto = state.profileRevision;
    avatar.remove();
    await until(() => state.profileRevision !== withPhoto, 'removed thumbnail');
    check(!nav.profile(withPhoto, 'fixture') && !nav.profile(state.profileRevision, 'fixture').thumbnail, 'old photo retained');
    button.setAttribute('aria-label', original);
    sidebar.dataset.accountName = 'mobile-reader';
    await until(() => nav.profile(state.profileRevision, 'fixture')?.name === 'mobile-reader', 'restored account');
  } else check(!nav.profile(firstIdentity, 'fixture'), 'identity on fallback');
  check(!nav.perform('tasks', 'personal', 'old'), 'stale document accepted');
  check(state.canCreate && state.canClip && act('collect'), 'personal actions unavailable');
  check(getComputedStyle(one('.list-tabs')).display === 'none', 'duplicate toolbar');
  nav.insets(93, true, 'fixture');
  check(html.style.getPropertyValue('--cv-dock-space') === '93px', 'bottom inset');
  // Ensure the small fixture can scroll even with a tall viewport.
  const list = one('.sidebar .conv-list');
  const row = list.querySelector('.phone-row, :scope > a.conv-item');
  if (native) {
    // A mixed-version page must not lose its regular controls or take a misrouted action.
    const layout = one('[data-phone-layout]');
    layout.dataset.phoneLayout = '2';
    await mode('legacy');
    check(!html.hasAttribute('data-cv-ui') && getComputedStyle(one('.list-tabs')).display !== 'none',
          'unknown layout hid web controls');
    layout.dataset.phoneLayout = '1';
    await mode('chats');
    const action = one('[data-phone-action=create]');
    action.removeAttribute('data-phone-action');
    await mode('legacy');
    check(!html.hasAttribute('data-cv-iphone') && !act('create'), 'partial interface kept dock');
    action.dataset.phoneAction = 'create';
    await mode('chats');
    const clone = action.cloneNode(true);
    action.after(clone);
    await mode('legacy');
    check(!act('create'), 'duplicate named controls accepted');
    clone.remove();
    await mode('chats');
    check(row.matches('.phone-row'), 'web should own row gestures');
    drag(row,-84,7);
    await until(() => row.dataset.open, 'row not opened with native navigation');
    check(!one('.cv-row-tools'), 'two swipe owners');
    drag(row,90);
    await until(() => !row.dataset.open, 'row did not retract');
  }
  const bounds = list.getBoundingClientRect();
  const edgeTap = new MouseEvent('click', {
    bubbles: true, cancelable: true, detail: 1, clientY: bounds.bottom - 12,
  });
  check(!(row.matches('a') ? row : row.querySelector('a')).dispatchEvent(edgeTap), 'faded row activated below dock');
  check((row.matches('a') ? list : row).dispatchEvent(new MouseEvent('click', {
    bubbles: true, cancelable: true, detail: 1, clientY: bounds.bottom - 100,
  })), 'visible row blocked by dock');
  row.style.minHeight = '1500px';
  list.scrollTop = 158;
  check(act('tasks'), 'tasks button');
  await mode('tasks');
  if (native) {
    const list = one('.sidebar > .work-list');
    const savedState = list.dataset.listState;
    if (list.querySelector('a.work-item-row')) {
      await until(() => tasksPage?.length, 'missing personal task metadata');
      check(tasksPage.length <= 20 && tasksPage.every(row => row.title &&
        Object.keys(row).every(k => ['title','status'].includes(k))), 'task cache includes private detail');
    }
    tasksPage = null;
    list.dataset.listState = 'loading';
    await until(() => state.taskLoading, 'pending task tab lacks progress');
    list.dataset.listState = 'error';
    await until(() => !state.taskLoading, 'retry hidden by loading overlay');
    check(!tasksPage, 'task failure overwrote valid data');
    list.dataset.listState = 'loading';
    await until(() => state.taskLoading, 'task load status not detected');
    list.dataset.listState = 'empty';
    await until(() => !state.taskLoading && tasksPage?.length === 0, 'empty tasks not cleared');
    list.dataset.listState = savedState;
  }
  check(act('chats'), 'chats button');
  await mode('chats');
  check(Math.abs(list.scrollTop - 158) < 1, 'return from tasks lost conversation scroll');
  row.style.removeProperty('min-height');
  list.scrollTop = 0;
  const filter = one('.sidebar > .search input');
  filter.focus();
  await mode('covered');
  check(!act('create'), 'hidden dock accepted action');
  filter.blur();
  await mode('chats');
  check(!act('account') && !one('.menu-layer'), 'profile reopened the web account menu');
  const profile = one('[data-phone-part=profile]');
  const anchor = one('.mobile-account-menu');
  check(state.canArchive && state.canLogout && getComputedStyle(anchor).visibility === 'hidden', 'missing profile actions');
  profile.removeAttribute('data-phone-part');
  await until(() => !state.canArchive && !state.canLogout, 'stale actions on an older server');
  check(!act('archive') && !act('logout') && getComputedStyle(anchor).visibility === 'visible', 'legacy avatar missing');
  profile.dataset.phonePart = 'profile';
  await until(() => state.canArchive && state.canLogout, 'profile recovery');
  check(!act('backup') && !act('steward'), 'unavailable reminders accepted');
  profile.dataset.stewardNeeds = '2';
  profile.dataset.backupDue = 'true';
  await until(() => state.stewardNeeds === 2 && state.backupDue, 'distinct profile reminders');
  profile.dataset.stewardNeeds = '0';
  delete profile.dataset.backupDue;
  await until(() => !state.stewardNeeds && !state.backupDue, 'stale reminders');
  for (const [action, back] of [['library', '.library-heading .mobile-back'], ['help', '.help-back']]) {
    check(act(action), 'direct profile link ' + action);
    await until(() => state.profileDetail && one(back), 'profile destination ' + action);
    check(location.hash === '#/' + action && !one('.menu-layer'), 'indirect profile navigation');
    one(back).click();
    await mode('chats');
  }
  row.style.minHeight = '1500px';
  list.scrollTop = 224;
  if (native) check(nav.openRecent(recents[0].id, 'fixture'), 'pending cache selection lost');
  else one('.conv-list a').click();
  await mode('detail');
  // Emulate WebKit losing the hidden list's position even in a DOM-only test.
  list.scrollTop = 0;
  check(!html.hasAttribute('data-cv-iphone'), 'dock in chat');
  await until(() => one('.mobile-back'), 'chat back');
  if (native) {
    await until(() => state.chatBack > 0 && html.hasAttribute('data-cv-chat'), 'chat edge action');
    const revision = state.chatBack;
    check(!nav.chatBack(revision, 'old') && !nav.chatBack(revision + 1, 'fixture'), 'stale chat back');
    await until(() => one('.stream .msg > .bubble .msg-text'), 'sample message');
    const message = one('.stream .msg > .bubble .msg-text');
    {
      const onScreen = [...document.querySelectorAll('.stream .msg[data-msg-id]')].slice(-30);
      await until(() => thread?.lines?.length === onScreen.length, 'no saved message page');
      check(thread.id === state.thread && location.hash === '#/c/' + thread.id &&
            thread.lines.every((line, i) => line.id === Number(onScreen[i].id.slice(4)) &&
              line.incoming === onScreen[i].classList.contains('incoming') &&
              Object.keys(line).every(k => ['id','text','sender','incoming','clipped'].includes(k))),
            'wrong message route, author or order');
      const stream = one('[data-phone-part=stream]');
      const lastGood = thread;
      stream.dataset.threadState = 'refreshing';
      await until(() => lastThreadEvent.event === 'threadVisible', 'warm web page hidden');
      check(thread === lastGood && !('lines' in lastThreadEvent), 'warm snapshot renewed native cache');
      stream.dataset.threadState = 'error';
      await until(() => lastThreadEvent.event === 'threadFailed', 'error not reported');
      check(thread === lastGood && !('lines' in lastThreadEvent), 'failed load overwrote the personal cache');
      stream.dataset.threadState = 'ready';
      await until(() => lastThreadEvent.event === 'thread', 'retry did not restore the live thread');
      const lastText = onScreen.at(-1).querySelector('.bubble .msg-text');
      const container = lastText.closest('.bubble');
      const original = [...lastText.childNodes];
      const visibleBody = lastText.textContent;
      check(visibleBody && thread.lines.at(-1).text === visibleBody, 'missing marked message text');
      // A lookalike CSS class must never make an unmarked field part of the cache.
      lastText.removeAttribute('data-phone-preview');
      await until(() => thread.lines.at(-1).text === '', 'unmarked body copied');
      lastText.dataset.phonePreview = 'body';
      await until(() => thread.lines.at(-1).text === visibleBody, 'restored body missed');
      const input = document.createElement('textarea');
      input.value = 'unsent-draft-must-never-cross';
      container.append(input);
      lastText.textContent = '短'.repeat(2047) + '🟠尾部';
      await until(() => thread.lines.at(-1).clipped, 'edit ignored');
      check(thread.lines.at(-1).text === '短'.repeat(2047) && !JSON.stringify(thread).includes(input.value),
            'draft leak or split emoji');
      input.remove();
      lastText.replaceChildren(...original);
      await until(() => !thread.lines.at(-1).clipped, 'restored message missed');
    }
    const menuOpen = async () => {
      // Closing a sheet steps back in history a moment later; a menu opened before that is closed by it.
      await until(() => !window.history.state?.cvLayer, 'previous sheet still in history');
      message.click();
      await until(() => one('.cv-bubble-grid') && !state.chatBack, 'message shortcuts');
      const grid = one('.cv-bubble-grid');
      const count = grid.querySelectorAll('button').length;
      check(count > 2 && count <= (innerWidth < 360 ? 8 : 10), 'too many message shortcuts');
      check(grid.querySelector('[data-cv-key=copy]') && grid.querySelector('[data-cv-key=quote]'), 'missing core actions');
      check(!grid.querySelector('.danger') && !grid.textContent.includes('删除'), 'destructive shortcut');
      check(!nav.chatBack(revision, 'fixture'), 'edge escaped message menu');
    };
    for (const change of ['version', 'missing', 'duplicate', 'disabled', 'sheet']) {
      await menuOpen();
      const menu = one('[data-phone-menu]');
      const quote = menu.querySelector('[data-phone-action=quote]');
      const old = one('[data-cv-key=quote]');
      if (change === 'version') menu.dataset.phoneMenu = '2';
      if (change === 'sheet') menu.parentElement.removeAttribute('data-phone-part');
      if (change === 'missing') quote.removeAttribute('data-phone-action');
      if (change === 'duplicate') quote.dataset.phoneAction = 'copy';
      if (change === 'disabled') quote.disabled = true;
      old.click(); // same tick, before the mutation observer
      await until(() => !one('.cv-bubble-grid'), 'unchanged shortcut after ' + change);
      check(!one('.quote-chip') && getComputedStyle(menu).display !== 'none', 'web fallback lost');
      one('.menu-cancel').click();
      await until(() => state.chatBack === revision && !one('.menu-layer'), 'close fallback');
    }
    await menuOpen();
    const grid = one('.cv-bubble-grid');
    drag(grid, -83);
    check(grid.dataset.cvPage === '1' && !one('.quote-chip'), 'menu swipe leaked to chat');
    drag(grid, 87);
    check(grid.dataset.cvPage === '0', 'menu swipe back');
    one('[data-cv-key=more]').click();
    await until(() => grid.dataset.cvPage === '1', 'secondary actions');
    check(one('.cv-bubble-grid') === grid && grid.parentElement.hasAttribute('data-cv-popup'), 'More left the message');
    check(!grid.querySelector('[data-cv-key=copy]') && grid.querySelector('[data-cv-key=back]'), 'secondary menu filtering');
    check(!one('.menu .danger') || grid.querySelector('[data-cv-key=delete][data-destructive]'), 'missing delete warning');
    grid.querySelector('[data-cv-key=back]').click();
    check(grid.dataset.cvPage === '0' && !grid.querySelector('[data-destructive]'), 'back to actions');
    one('.menu-layer').click();
    await until(() => !one('[data-cv-anchor]') && state.chatBack === revision, 'menu cancellation');
    await menuOpen();
    one('.menu-layer').click();
    await until(() => !one('.cv-bubble-grid') && state.chatBack === revision, 'dismiss outside bubble');
    await menuOpen();
    one('[data-cv-key=text]').click();
    await until(() => one('[data-cv-select]') && !getSelection().isCollapsed, 'select message text');
    getSelection().removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    await until(() => !one('[data-cv-select]') && state.chatBack === revision, 'release selection');
    await menuOpen();
    const translated = one('[data-phone-menu] [data-phone-action=quote]');
    translated.textContent = '新版回复 / Reply with context';
    one('[data-cv-key=quote]').click();
    await until(() => one('.quote-chip') && !one('.cv-bubble-grid'), 'quote via menu');
    check(document.querySelectorAll('.quote-chip').length === 1, 'duplicate quote');
    one('.quote-chip-rm').click();
    document.activeElement?.blur();
    await until(() => !one('.quote-chip') && state.chatBack === revision, 'remove quote');
    // The second swipe can start with the composer focused. WebKit may
    // move focus during that swipe. Keep both references in their real order.
    const sample = side => one('.stream .msg.' + side + ':has(.quote-btn):has(> .bubble .msg-text)');
    const a = sample('incoming'), b = sample('outgoing');
    const marker = row => '#' + row.id.slice('msg-'.length);
    const markers = () => Array.from(document.querySelectorAll('.quote-chip-jump > .mono'), el => el.textContent).join(',');
    const selectedChip = () => one('.quote-chip[data-cv-quoted] .quote-chip-jump > .mono')?.textContent;
    const pair = [a,b].map(marker).join(',');
    drag(a.querySelector('.msg-text'), 75, 3);
    await until(() => markers() === marker(a) && selectedChip() === marker(a), 'first quote missing');
    const input = one('.composer textarea');
    input.focus();
    drag(b.querySelector('.msg-text'), -78, 2, 'editor-blur');
    await until(() => markers() === pair && selectedChip() === marker(b), 'second quote lost during blur');
    drag(a.querySelector('.msg-text'), 85, 2);
    await until(() => markers() === pair && selectedChip() === marker(a) &&
      one('[data-cv-quoted="repeat"]'), 'repeat quote hidden or duplicated');
    one('.quote-chip-rm').click();
    await until(() => markers() === marker(b), 'wrong primary after remove');
    input.focus();
    for (const reason of ['window-blur', 'rotate', 'keyboard-cancel', 'keyboard-retreat', 'keyboard-hidden']) {
      drag(a.querySelector('.msg-text'), 76, 3, reason);
      await new Promise(resolve => requestAnimationFrame(resolve));
      check(markers() === marker(b), 'interruption still quoted / ' + reason);
    }
    // The first quote brings up the keyboard. A height-only resize can
    // arrive after the second horizontal drag crossed its threshold.
    let fallbackClicks = 0;
    a.querySelector('.quote-btn').addEventListener('click', () => fallbackClicks++);
    drag(a.querySelector('.msg-text'), 76, 3, 'keyboard');
    check(fallbackClicks <= 1, 'duplicate fallback quote');
    await until(() => markers() === [b,a].map(marker).join(',') && selectedChip() === marker(a),
      'keyboard resize interrupted re-quote');
    for (const count of [1,0]) {
      one('.quote-chip-rm').click();
      await until(() => document.querySelectorAll('.quote-chip').length === count, 'clear quote sequence');
    }
    input.blur();
    // Model a release that still exposes quote buttons but no drag handler.
    for (const [kind, dx] of [['incoming',82], ['outgoing',-82]]) {
      const real = one('.stream .msg.' + kind + ':has(.quote-btn):has(> .bubble .msg-text)');
      check(real, 'missing ' + kind + ' message');
      const copy = real.cloneNode(true);
      copy.removeAttribute('data-quote-swipe');
      copy.removeAttribute('id');
      copy.removeAttribute('data-message-seq');
      real.after(copy);
      const target = copy.querySelector('.bubble .msg-text');
      let quotes = 0, menus = 0;
      copy.querySelector('.quote-btn').onclick = () => quotes++;
      copy.querySelector('.menu-btn').onclick = () => menus++;
      for (const args of [[dx/4],[dx,0,'cancel'],[dx,0,'retreat'],[dx,0,'commit',8],[10,78]]) drag(target,...args);
      check(!quotes && !menus && !one('.cv-swipe-hint'), 'cancelled swipe committed');
      // Reproduce the physical phone's height transition and compare it
      // with a real pinch at the same reported scale.
      const originalViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
      try {
        const viewport = {scale:812/734, width:innerWidth * 734/812, offsetLeft:0};
        Object.defineProperty(window, 'visualViewport', {configurable:true, value:viewport});
        drag(target,dx,7);
        check(!quotes && !menus, 'pinch zoom started a swipe');
        viewport.width = innerWidth;
        drag(target,dx,7);
        check(quotes === 1 && !menus, 'full-width toolbar resize suppressed a swipe');
      } finally {
        if (originalViewport) Object.defineProperty(window, 'visualViewport', originalViewport);
        else delete window.visualViewport;
      }
      copy.dataset.quoteSwipe = 'true';
      drag(target,dx,7);
      check(quotes === 1, 'competing with web quote handler');
      // The page excludes both targets from its own gesture. Keep link
      // clicks and thumbnail previews intact until a horizontal drag wins.
      const inline = document.createElement('span');
      inline.innerHTML = '<a class="msg-link" href="#test">link</a><button>other</button><video></video>';
      target.append(inline);
      const photos = document.createElement('div');
      photos.className = 'thumbs n1';
      photos.dataset.phonePart = 'thumbnails';
      photos.innerHTML = '<div class="thumb-wrap"><button class="thumb" data-phone-part="thumbnail"><img></button></div>';
      copy.append(photos);
      let taps = 0;
      photos.onclick = inline.onclick = e => { e.preventDefault(); taps++; };
      for (const node of [inline.querySelector('a'), photos.querySelector('img')]) {
        const count = quotes;
        node.click();
        for (const args of [[dx/4],[dx,0,'cancel'],[dx,0,'retreat'],[dx,0,'commit',8],[10,78]]) drag(node,...args);
        check(quotes === count && !menus, 'inline target swallowed tap or scroll');
        drag(node, dx, 4);
        check(quotes === count + 1 && !one('.cv-swipe-hint'), 'inline quote not committed once');
      }
      for (const node of [inline.querySelector(':scope > button'), inline.querySelector('video')]) drag(node, dx, 4);
      check(taps === 2 && quotes === 3 && !menus, 'inline gestures leaked to controls');
      inline.remove();
      photos.remove();
      drag(target,-dx,4);
      check(menus === 1, 'reverse swipe missed bubble menu');
      copy.remove();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    // Simulate a pinned stream following the last bubble's height change in
    // the next frame. Use deterministic geometry in DOM-only runs as well.
    const history = document.createElement('div');
    history.className = 'stream';
    history.dataset.phonePart = 'stream';
    history.innerHTML = '<div class="msg" data-msg-id="stub"><button data-phone-part="fold" class="msg-fold-toggle" aria-expanded="false">展开全文</button></div>';
    const bubble = history.firstElementChild;
    const expand = bubble.firstElementChild;
    let height = 260;
    Object.defineProperty(history, 'clientHeight', {value: 520});
    Object.defineProperty(history, 'scrollTop', {value: 360, writable: true});
    history.getBoundingClientRect = () => ({top: 60});
    Object.defineProperty(bubble, 'offsetHeight', {get: () => height});
    bubble.getBoundingClientRect = () => ({top: 680 - history.scrollTop});
    document.body.append(history);
    expand.onclick = () => {
      expand.setAttribute('aria-expanded', 'true');
      height += 1800;
      requestAnimationFrame(() => { history.scrollTop += 1800; });
    };
    expand.click();
    for (let n = 0; n < 3; n++) await new Promise(resolve => requestAnimationFrame(resolve));
    check(history.scrollTop === 360, 'expanding a pinned message jumped to the end');
    history.remove();
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.append(dialog);
    check(!nav.chatBack(revision, 'fixture'), 'edge escaped overlay');
    await until(() => !state.chatBack, 'disable edge while covered');
    dialog.remove();
    await until(() => state.chatBack === revision, 're-enable edge');
    check(nav.chatBack(revision, 'fixture'), 'edge back to list');
  } else one('.mobile-back').click();
  await mode('chats');
  check(!html.hasAttribute('data-cv-chat'), 'chat styling leaked');

  check(Math.abs(list.scrollTop - 224) < 1, 'return from chat lost conversation scroll');
  list.scrollTop = 192;
  check(act('search'), 'global search');
  // The first visit loads the search chunk before the dock can inspect its back link.
  await until(() => one('[data-phone-part=search-back]'), 'search page mount');
  await mode('search');
  list.scrollTop = 0;
  check(!act('collect') && !act('account'), 'search accepted an unmounted control');
  check(!act('home', 'shared-7'), 'stale search scope');
  check(one('.search-input') !== document.activeElement, 'tab forced open keyboard');
  one('.search-input').focus();
  await mode('detail');
  one('.search-input').blur();
  await mode('search');
  check(act('chats'), 'search to conversations');
  await mode('chats');
  check(Math.abs(list.scrollTop - 192) < 1, 'return from search lost conversation scroll');
  check(act('search'), 'reopen global search');
  await mode('search');
  check(act('tasks'), 'search to tasks');
  await mode('tasks');
  check(act('search'), 'tasks to search');
  await mode('search');
  check(act('home'), 'restore underlying page for native tab');
  await mode('tasks');
  check(act('chats'), 'tasks to conversations');
  await mode('chats');
  check(Math.abs(list.scrollTop - 192) < 1, 'search and task switches lost list position');
  row.style.removeProperty('min-height');
  list.scrollTop = 0;

  check(!act('members') && !act('admin') && !act('profile', 'shared-7'), 'invalid settings action');
  for (const [action, tab] of [['profile', 'account'], ['agents', 'agents'], ['tokens', 'tokens'], ['appearance', 'appearance']]) {
    check(act(action), 'profile entry ' + action);
    await mode('settings');
    check(location.hash === '#/settings/' + tab, 'settings route ' + action);
    await until(() => one('.settings-tabs a[aria-current=page]')?.hash === location.hash, 'selected settings tab ' + tab);
    const title = '.settings[data-cv-settings="' + tab + '"] .cv-settings-title';
    await until(() => one(title), 'phone title ' + tab);
    check(getComputedStyle(one('.settings-tabs')).display === 'none', 'visible settings strip ' + tab);
    if (action === 'profile') {
      const picker = '.account-profile-row input[type=file][accept*="image/"]';
      await until(() => one(picker), 'avatar picker');
      const input = one(picker);
      // Idle layout work must not rewrite accessibility labels.
      const labels = [...document.querySelectorAll('.cv-settings-title, .cv-pick-photo')];
      let rewrites = 0;
      const watch = new MutationObserver(changes => { rewrites += changes.length; });
      for (const label of labels) watch.observe(label, {attributeFilter: ['aria-label']});
      window.dispatchEvent(new Event('resize'));
      for (let n = 0; n < 4; n++) await new Promise(resolve => requestAnimationFrame(resolve));
      watch.disconnect();
      check(!rewrites, 'idle settings repeatedly rewrote accessibility labels');
      if (native) {
        await until(() => state.settingsPage === 'account', 'native title');
        const settings = one('[data-phone-settings]');
        const heading = one('[data-phone-part=settings-heading]');
        const original = settings.dataset.settingsTitle;
        settings.dataset.settingsTitle = 'Profile · 新名称';
        await until(() => state.settingsTitle === settings.dataset.settingsTitle, 'settings title was inferred from text');
        settings.dataset.settingsTitle = original;
        heading.removeAttribute('data-phone-part');
        check(!nav.settings('back', 'account', 'fixture'), 'stale native header accepted back');
        await until(() => !state.settingsPage && !settings.hasAttribute('data-cv-native'), 'web header not restored');
        heading.dataset.phonePart = 'settings-heading';
        await until(() => state.settingsPage === 'account' && state.settingsTitle === original, 'header failed to recover');
        check(one('.settings[data-cv-native]') && getComputedStyle(one('.settings > .conv-header')).display === 'none', 'duplicate settings header');
        check(!nav.settings('back', 'agents', 'fixture') && !nav.settings('back', 'account', 'old'), 'stale return');
        check(!nav.settings('delete', 'account', 'fixture'), 'unknown native action');
        check(!nav.finishAvatar('expired', 'AAAA', 'fixture'), 'unknown avatar request');
        one('.cv-pick-photo')?.click();
        await new Promise(resolve => requestAnimationFrame(resolve));
        check(!state.avatarTicket, 'untrusted script opened Photos');
        const modal = document.createElement('div');
        modal.setAttribute('aria-modal', 'true');
        document.body.append(modal);
        check(!nav.settings('back', 'account', 'fixture'), 'back escaped modal');
        modal.remove();
        check(nav.settings('directory', 'account', 'fixture'), 'native title tap');
        await until(() => state.settingsPage === 'index', 'native directory');
      } else {
        check(!one('.settings[data-cv-native]') && !one('.cv-pick-photo'), 'native controls on fallback');
        one(title).click();
      }
      check(one('.settings[data-cv-index]') && getComputedStyle(one('.settings-tabs')).flexDirection === 'column', 'vertical directory');
      check(getComputedStyle(one('.settings-content')).display === 'none', 'detail still visible');
      if (native) {
        check(nav.settings('back', 'index', 'fixture'), 'native directory back');
        await until(() => state.settingsPage === 'account', 'return to account');
      } else one('.settings .conv-header h2 a').click();
      check(!one('.settings[data-cv-index]') && one(picker) === input, 'back lost current settings form');
    }
    check(!act('collect') && !act('tokens'), 'inactive dock accepted actions');
    if (native) check(nav.settings('back', tab, 'fixture'), 'native back ' + tab);
    else one('.settings .conv-header h2 a').click();
    await mode('chats');
  }

  check(act('directory'), 'open directory');
  await mode('settings');
  const agents = '.settings[data-cv-index] .settings-tabs a[href$="/settings/agents"]';
  await until(() => one(agents), 'all settings');
  one(agents).click();
  await until(() => one('.settings[data-cv-settings="agents"]:not([data-cv-index])'), 'directory to detail');
  // Reproduce a frame where the URL and React tab disagree even on a fast machine.
  const agentSettings = one('[data-phone-settings]');
  agentSettings.dataset.settingsTab = 'account';
  await until(() => !agentSettings.hasAttribute('data-cv-settings'), 'stale settings controls retained');
  agentSettings.dataset.settingsTab = 'agents';
  await until(() => agentSettings.dataset.cvSettings === 'agents', 'detail after React commit');
  check(!one(agents), 'tab remount unexpectedly reopened the directory');
  one('.settings .conv-header h2 a').click();
  check(one(agents) && location.hash === '#/settings/agents', 'back skipped directory');
  const trace = '.settings-tabs a[href$="/settings/traces"]';
  if (one(trace)) {
    one(trace).click();
    await until(() => one('.settings[data-cv-settings="traces"]:not([data-cv-index])'), 'trace detail');
    one('.settings .conv-header h2 a').click();
    await until(() => one('.settings[data-cv-index]') && one(agents), 'back from trace to directory');
  }
  one('.settings .conv-header h2 a').click();
  await mode('chats');

  check(act('archive'), 'open archive');
  await until(() => one('.archived-back'), 'missing archive');
  check(act('archive') && !one('.menu-layer'), 'archive should open without a menu');
  await new Promise(resolve => requestAnimationFrame(resolve));
  check(one('.archived-back'), 'second tap toggled archive off');
  one('.archived-back').click();
  await until(() => !one('.archived-back') && list.dataset.listState === 'ready', 'return from archive');

  // Simulate an action from before a workspace change, then a read-only team.
  const side = one('.sidebar');
  const link = one('.sidebar-tools a[href$="/search"]');
  const personalRows = recents;
  history.replaceState(null, '', '#/w/7/');
  check(!act('collect') && !act('create', 'shared-7'), 'uncommitted navigation');
  for (const action of ['library', 'help', 'archive', 'logout', 'steward', 'backup']) {
    check(!act(action) && !act(action, 'shared-pending'), 'uncommitted profile action ' + action);
  }
  check(!act('directory', 'shared-7') && !act('directory', 'shared-pending'), 'uncommitted directory');
  one('.space-switcher-btn').dataset.spaceId = '7';
  link.href = '#/w/7/search';
  one('.new-conv-head').disabled = true;
  await until(() => state.scope === 'shared-7', 'team');
  check(!state.profileRevision && !nav.profile(firstIdentity, 'fixture'), 'team retained personal profile');
  if (native) {
    one('.conv-list .conv-title').firstChild.nodeValue = '共享空间测试会话';
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    check(personalRows === recents && !nav.openRecent(personalRows[0].id, 'fixture'),
          'team replaced personal cache or opened a personal selection');
  }
  for (const a of ['collect', 'notices', 'create', 'clip', 'profile', 'agents', 'tokens']) {
    check(!act(a, 'shared-7') && !act(a), 'team accepted ' + a);
  }
  one('.new-conv-head').disabled = false;
  await until(() => state.canCreate, 'team contributor');
  check(!act('collect', 'shared-7'), 'team accepted personal collection');
  history.replaceState(null, '', '#/w/8/');
  check(!act('create', 'shared-7') && !act('create', 'shared-8'), 'stale team');
  side.dataset.phoneNavigation = 'unknown';
  await mode('legacy');
  check(!html.hasAttribute('data-cv-iphone'), 'failed to restore web UI');
  nav.dispose();
}
