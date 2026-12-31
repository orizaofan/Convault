// Runs only in the app's private WebKit content world. React owns the route, list
// selection, search history and permissions. Only preview rendered personal messages. Never cache form values.
(() => {
  const nativeBar = typeof nativeSettings !== 'undefined' && nativeSettings === true;
  const port = window.webkit.messageHandlers.cvNavigation;
  const html = document.documentElement;
  const media = matchMedia('(max-width: 760px), (pointer: coarse) and (max-height: 500px)');
  const appearance = matchMedia('(prefers-color-scheme: dark)');
  const style = document.createElement('style');
  style.textContent = styles;
  const previous = window.cvPhone;
  if (previous) previous.dispose();
  document.head.append(style);
  // Web layout CSS and markup must be available together. Only activate once
  // the current document has signalled the version understood by this client.
  let compatibleLayout = null;
  let profileHome = '';
  let last = '', frame = 0, disposed = false, openingSearch = false;
  // Use only the personal sidebar identity and its account button thumbnail.
  let identity = null, profileRevision = 0;
  function trackAccount(c) {
    const button = c?.state.scope === 'personal' && ['chats','tasks'].includes(c.state.mode) ? c.account : null;
    const name = button && c.sidebar.dataset.accountName?.trim().slice(0, 128);
    const image = unique(button, 'img');
    const src = image?.getAttribute('src') || '';
    const loaded = !!(image?.complete && image.naturalWidth && image.naturalHeight);
    if (!name) { identity = null; return; }
    if (!identity || identity.name !== name || identity.image !== image ||
        identity.src !== src || identity.loaded !== loaded) {
      identity = { name, image, src, loaded };
      profileRevision++;
    }
    c.state.profileRevision = profileRevision;
  }
  function accountPicture(event) {
    if (event.target.closest?.('button[data-phone-action=account]')) schedule();
  }

  let chatLink = null, chatRoute = '', chatRevision = 0;
  function chatTarget(c) {
    if (c?.state.mode !== 'detail' || c.state.scope === 'shared-pending') return null;
    const chat = unique(c.layout, '[data-phone-conversation]');
    if (!part(chat, 'stream')) return null;
    const back = part(chat, 'chat-back');
    if (!back || back.hash !== c.search.hash.slice(0, -'search'.length)) return null;
    return back;
  }
  const chatCovered = () => modal() || !!document.querySelector('[data-phone-part=selection],.side-panel,.viewer,[data-message-editing]');

  // The chat slides over the real list, so a drag can reveal it before the
  // route changes. Only one page transition runs at a time. Anything unexpected
  // falls back to the ordinary, immediate route change.
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const glide = 'cubic-bezier(.22,1,.36,1)';
  let motion = null, returning = false;
  const animated = layout => !reduceMotion.matches && layout.dataset.motion === 'full';
  function startMotion(kind, c) {
    endMotion();
    const main = unique(c.layout, ':scope > main:not([hidden])');
    if (!main) return null;
    motion = {kind, main, layout:c.layout, sidebar:c.sidebar, hash:location.hash, width:innerWidth, animations:[], timer:0};
    html.dataset.cvIphone = c.tasks.getAttribute('aria-pressed') === 'true' ? 'tasks' : 'chats';
    html.dataset.cvNav = kind;
    return motion;
  }
  function endMotion() {
    if (!motion) return;
    const {main, sidebar, animations, timer} = motion;
    motion = null;
    clearTimeout(timer);
    animations.forEach(animation => animation.cancel());
    main.style.removeProperty('translate');
    sidebar.style.removeProperty('translate');
    html.style.removeProperty('--cv-nav-p');
    html.removeAttribute('data-cv-nav');
    // sync() leaves the list styling alone while both pages are visible.
    last = '';
    schedule();
  }
  const shadeOpacity = p => (1 - p) * 0.12;
  function place(x) {
    motion.x = x;
    const p = Math.max(0, Math.min(1, x / motion.width));
    motion.p = p;
    motion.main.style.translate = x + 'px 0';
    motion.sidebar.style.translate = (p - 1) * 22 + '% 0';
    html.style.setProperty('--cv-nav-p', p.toFixed(4));
  }
  function settle(x, duration, done) {
    const current = motion;
    current.animations.forEach(animation => animation.cancel());
    current.animations = [];
    const from = [current.main, current.sidebar].map(el => el.style.translate);
    const fromShade = shadeOpacity(current.p ?? 0);
    place(x);
    if (!duration || !animated(current.layout)) return done();
    const toShade = shadeOpacity(current.p);
    current.animations = [current.main, current.sidebar].map((el, i) =>
      el.animate([{translate:from[i]}, {translate:el.style.translate}], {duration, easing:glide}));
    try {
      current.animations.push(current.sidebar.animate(
        [{opacity:fromShade}, {opacity:toShade}],
        {duration, easing:glide, pseudoElement:'::after'}
      ));
    } catch (_) {}
    const finish = () => {
      if (motion !== current || current.settled) return;
      current.settled = true;
      clearTimeout(current.timer);
      done();
    };
    current.settled = false;
    current.animations[0].onfinish = finish;
    // Still finish the navigation if WebKit suspends the animation.
    current.timer = setTimeout(finish, duration + 300);
  }
  function canReturn() {
    return nativeBar && !disposed && chatLink?.isConnected && chatRoute === location.hash && !chatCovered() &&
      chatTarget(controls()) === chatLink && window.getSelection()?.isCollapsed !== false;
  }
  function beginReturn() {
    if (!canReturn()) return false;
    const c = controls();
    if (!startMotion('pop', c)) return false;
    motion.link = chatLink;
    const list = listFor(c.sidebar, 'chats');
    const saved = positions.get(c.sidebar);
    if (list && saved?.scope === c.state.scope) list.scrollTop = saved.top;
    place(0);
    return true;
  }
  function finishReturn(commit, speed = 0) {
    const current = motion;
    const left = commit ? current.width - current.x : current.x;
    const duration = Math.max(140, Math.min(320, speed > 0 && commit ? (left / speed) * 1000 : 320 * Math.sqrt(left / current.width)));
    if (!commit) return settle(0, duration, endMotion);
    settle(current.width, duration, () => {
      if (!current.link.isConnected || current.hash !== location.hash) return endMotion();
      returning = true;
      try { current.link.click(); } finally { returning = false; }
      // Keep the chat off screen until React has mounted the list. If the page
      // refuses to leave, bring the conversation back.
      let tries = 0;
      const wait = () => {
        if (motion !== current) return;
        if (!current.layout.isConnected || current.layout.dataset.phoneMain === 'list') endMotion();
        else if (++tries < 40) current.timer = setTimeout(wait, 16);
        else settle(0, 240, endMotion);
      };
      wait();
    });
  }
  // Show the conversation arriving from the right. Mounting a long chat can take
  // longer than the whole transition, so it only sets off once it has been painted.
  function pushChat(c) {
    if (!nativeBar || !animated(c.layout) || !startMotion('push', c)) return;
    const current = motion;
    place(current.width);
    let tries = 0;
    const wait = () => {
      if (motion !== current) return;
      if (current.layout.isConnected && current.layout.dataset.phoneMain === 'detail') {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (motion === current) settle(0, 380, endMotion);
        }));
      } else if (++tries < 40) current.timer = setTimeout(wait, 16);
      else endMotion();
    };
    wait();
  }
  function returnTap(event) {
    if (returning || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest?.('[data-phone-part=chat-back]');
    if (!link || link !== chatLink) return;
    // A second tap waits for the return already in progress.
    if (motion?.kind !== 'pop') {
      const layout = link.closest('[data-phone-layout]');
      if (!layout || !animated(layout) || !beginReturn()) return;
      finishReturn(true);
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function interruptMotion(event) {
    if (!motion || (event.type === 'resize' && motion.width === innerWidth) ||
        (event.type === 'visibilitychange' && !document.hidden)) return;
    endMotion();
  }

  // The server's regular message sheet remains the source of both permissions
  // and actions. Only decorate the matching sheet, never infer a command from
  // a message body or implement a write operation in the app.
  // The keys come from React's menu items. Localized strings are output only.
  const shortcuts = new Map([
    ['copy', ['copy', '复制', 'Copy']],
    ['quote', ['quote', '引用', 'Quote']],
    ['multi', ['multi', '多选', 'Select']],
    ['edit', ['edit', '编辑', 'Edit']],
    ['pin', ['pin', '置顶', 'Pin']],
    ['unpin', ['unpin', '取消置顶', 'Unpin']],
    ['collect', ['collect', '加入材料', 'Collect']],
    ['remove', ['remove', '移出材料', 'Remove']],
    ['summary', ['summary', '总结', 'Summary']],
    ['resummarize', ['summary', '再总结', 'Refresh']],
    ['task', ['task', '新建任务', 'Task']],
    ['source', ['source', '原文', 'Source']],
  ]);
  const secondary = new Map([
    ['brief', ['brief', '提炼要求', 'Distill']],
    ['consult', ['consult', '征询意见', 'Consult']],
    ['project', ['project', '复制到项目', 'Project']],
    ['addTask', ['addTask', '加入任务', 'Add task']],
    ['clear', ['clear', '清除摘要', 'Clear']],
    ['cancelSummary', ['clear', '取消总结', 'Cancel']],
    ['delete', ['delete', '删除', 'Delete']],
  ]);
  function unique(root, selector) {
    const nodes = root?.querySelectorAll(selector);
    return nodes?.length === 1 ? nodes[0] : null;
  }
  function part(root, name) {
    return unique(root, '[data-phone-part="' + name + '"]');
  }
  function listFor(sidebar, mode) {
    return unique(sidebar, '[data-phone-list="' + mode + '"]:not([hidden])');
  }
  function rowAction(row, action) {
    const button = unique(row, 'button[data-phone-action="' + action + '"]');
    return button && !button.disabled ? button : null;
  }
  let popup = null, hold = null, selectable = null;
  function resetSelection() {
    if (selectable && (!selectable.isConnected || window.getSelection()?.isCollapsed)) {
      selectable.removeAttribute('data-cv-select');
      selectable = null;
    }
  }
  const nativeTarget = 'a,button,input,textarea,select,summary,[contenteditable],[role=button],audio,video,img,canvas,pre,code,table,[data-phone-part=citations]';
  function zoomed() {
    const v = window.visualViewport;
    // On iPhone hiding the native toolbar can change scale by the ratio
    // of the old and new heights (812/734), with all 402pt still visible.
    return v?.scale > 1.01 && !(Math.abs(v.width - innerWidth) < 1 && !v.offsetLeft);
  }
  function bubbleAt(target, thumbnail = false) {
    if (!chatLink || !target?.closest || target.closest(nativeTarget) || target.closest('[data-cv-select]') ||
        zoomed() || window.getSelection()?.isCollapsed === false) return null;
    const bubble = target.closest(thumbnail ? '[data-phone-part=thumbnails]' : '[data-phone-part=bubble]');
    if (!bubble?.parentElement?.matches('[data-msg-id]') ||
        !bubble.closest('[data-phone-part=stream]') ||
        bubble.closest('[data-phone-conversation]') !== chatLink.closest('[data-phone-conversation]')) return null;
    return bubble && !chatCovered() ? bubble : null;
  }
  function clearHold() {
    if (hold) clearTimeout(hold.timer);
    hold = null;
  }
  function startHold(event) {
    clearHold();
    resetSelection();
    if (!event.isTrusted || event.touches.length !== 1) return;
    const {clientX:x, clientY:y} = event.touches[0];
    if (x < 28 || x > innerWidth - 28) return;
    const bubble = bubbleAt(event.target);
    if (!bubble) return;
    const timer = setTimeout(() => {
      hold = null;
      if (bubble.isConnected && bubbleAt(event.target) === bubble && !bubble.parentElement.hasAttribute('data-drag')) {
        if (showBubbleMenu(bubble, x, y)) port.postMessage({version:1, documentID, event:'bubbleHeld'});
      }
    }, 380);
    hold = {x, y, timer};
  }
  function moveHold(event) {
    if (contact?.recover) {
      const t = event.touches[0];
      // If React kept tracking, it also owns any subsequent cancellation.
      if (contact.row.hasAttribute('data-drag') || event.touches.length !== 1 ||
          Math.abs(t.clientY-contact.y) > Math.max(32, Math.abs(t.clientX-contact.x)*.85)) {
        contact.recover = false;
      }
    }
    if (!hold) return;
    const finger = event.touches[0];
    if (event.touches.length !== 1 || Math.hypot(finger.clientX-hold.x, finger.clientY-hold.y) > 9) clearHold();
  }
  function tapBubble(event) {
    if (!nativeBar || event.defaultPrevented || event.button !== 0) return;
    const bubble = bubbleAt(event.target);
    if (!bubble || !showBubbleMenu(bubble, event.clientX, event.clientY)) return;
    event.preventDefault();
    event.stopPropagation();
  }
  function showBubbleMenu(bubble, x, y) {
    const row = bubble.parentElement;
    const trigger = rowAction(row, 'message');
    if (!trigger || popup || row.hasAttribute('data-drag')) return false;
    const rect = bubble.getBoundingClientRect();
    const inside = y >= rect.top && y <= rect.bottom;
    // The existing IntersectionObserver dismisses the sheet when its
    // trigger leaves the stream. Keep it beside the tap even in a long post.
    const anchor = inside ? y : (rect.top + rect.bottom) / 2;
    row.style.setProperty('--cv-anchor', Math.max(0, anchor - row.getBoundingClientRect().top - 22) + 'px');
    row.setAttribute('data-cv-anchor', '');
    popup = {row, bubble, trigger, route:location.hash, dx:x - rect.left, dy:anchor - rect.top};
    popup.timeout = setTimeout(() => { if (popup && !popup.layer) clearPopup(); }, 500);
    trigger.click();
    return true;
  }
  function clearPopup() {
    const p = popup;
    if (!p) return;
    popup = null;
    clearTimeout(p.timeout);
    p.detach?.();
    p.row.removeAttribute('data-cv-anchor');
    p.row.style.removeProperty('--cv-anchor');
  }
  function refreshPopup() {
    const p = popup;
    if (!p) return;
    if (!p.trigger.isConnected || p.route !== location.hash || !media.matches ||
        (p.layer && (!p.layer.isConnected || p.trigger.getAttribute('aria-expanded') !== 'true'))) {
      clearPopup();
      return;
    }
    if (p.layer) {
      p.validate?.();
      return;
    }
    if (p.trigger.getAttribute('aria-expanded') !== 'true') return;
    const layer = part(document, 'message-sheet');
    if (!layer?.matches('[role=dialog][aria-modal=true]')) return;
    const menu = unique(layer, ':scope > [role=menu]');
    const cancel = unique(layer, ':scope > button[data-phone-action="cancel"]');
    if (!menu || !cancel || !menu.id || menu.id !== p.trigger.getAttribute('aria-controls')) return;
    p.layer = layer;
    // An older page, an ambiguous action or a stale sheet must stay usable as a web menu.
    if (menu.dataset.phoneMenu !== '1') return;
    const buttons = [...menu.querySelectorAll('button')];
    const actions = new Map();
    for (const button of buttons) {
      const action = button.dataset.phoneAction;
      if (!action || actions.has(action) || !button.matches('[role=menuitem]')) return;
      actions.set(action, button);
    }
    const zh = html.lang.startsWith('zh');
    const text = unique(p.bubble, '[data-phone-preview=body]');
    const entries = [];
    for (const [action, [icon, cn, en]] of shortcuts) {
      const button = actions.get(action);
      if (!button || button.disabled || button.hasAttribute('data-danger')) continue;
      entries.push({icon, button, label:zh ? cn : en});
    }
    if (!entries.length) return;
    if (text && entries[0].icon === 'copy') {
      entries.splice(entries[1]?.icon === 'quote' ? 2 : 1, 0, {icon:'text', label:zh ? '选字' : 'Text'});
    }
    // Use a sibling so React owns the unmodified list, its Cancel button,
    // keyboard focus restoration, confirmations and the iOS back action.
    const grid = document.createElement('div');
    grid.className = 'cv-bubble-grid';
    grid.setAttribute('role', 'menu');
    grid.tabIndex = -1;
    grid.setAttribute('aria-label', menu.getAttribute('aria-label'));
    const stream = p.row.closest('[data-phone-part=stream]');
    if (!stream) return;
    const fallback = () => {
      p.detach?.();
      p.detach = p.validate = null;
      menu.querySelector('button:not(:disabled)')?.focus({preventScroll:true});
    };
    const signature = button => [button.dataset.phoneAction, button.disabled, button.dataset.danger].join(':');
    const original = buttons.map(signature);
    p.validate = () => {
      const current = menu.querySelectorAll('button');
      const valid = p.trigger.isConnected && p.trigger.getAttribute('aria-expanded') === 'true' &&
        layer === part(document, 'message-sheet') && layer.matches('[role=dialog][aria-modal=true]') &&
        cancel.dataset.phoneAction === 'cancel' && !cancel.disabled &&
        p.trigger === rowAction(p.row, 'message') && menu.parentElement === layer && layer.isConnected &&
        cancel.parentElement === layer && menu.dataset.phoneMenu === '1' &&
        menu.id === p.trigger.getAttribute('aria-controls') && current.length === buttons.length &&
        buttons.every((b, i) => b === current[i] && signature(b) === original[i]);
      if (!valid) fallback();
      return valid;
    };
    const select = () => {
      cancel.click();
      requestAnimationFrame(() => {
        if (disposed || !text.isConnected || p.route !== location.hash) return;
        p.bubble.setAttribute('data-cv-select', '');
        selectable = p.bubble;
        const range = document.createRange();
        range.selectNodeContents(text);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
    };
    const available = layer.clientWidth || innerWidth;
    const cols = available < 360 ? 4 : 5;
    const extras = buttons.filter(b => !b.disabled && !entries.some(e => e.button === b)).map(button => {
      const match = secondary.get(button.dataset.phoneAction);
      return {icon:match?.[0] || 'action', button, label:match ? match[zh ? 1 : 2] : button.textContent.trim()};
    });
    const capacity = cols * 2;
    // Keep the same layer, pointer and platform back-stack entry on every page.
    const pages = [];
    const rest = [...entries, ...extras];
    const first = entries.length > capacity || extras.length ? Math.min(entries.length, capacity-1) : entries.length;
    pages.push(rest.splice(0, first));
    while (rest.length) pages.push(rest.splice(0, rest.length > capacity-1 ? capacity-2 : capacity-1));
    let page = 0, columns;
    function render(index) {
      if (popup !== p || !grid.isConnected || !pages[index]) return;
      page = index;
      const shown = [...pages[page]];
      if (page < pages.length-1) shown.push({icon:'more', label:zh ? '更多' : 'More'});
      if (page) shown.push({icon:'back', label:zh ? '返回' : 'Back'});
      columns = shown.length <= cols ? shown.length : Math.ceil(shown.length / 2);
      grid.style.setProperty('--cv-cols', columns);
      grid.toggleAttribute('data-two-rows', shown.length > columns);
      grid.dataset.cvPage = page;
      grid.replaceChildren();
      for (const {icon, button, label} of shown) {
        const key = document.createElement('button');
        key.type = 'button';
        key.setAttribute('role', 'menuitem');
        key.setAttribute('aria-label', button?.getAttribute('aria-label') || button?.textContent.trim() || label);
        key.dataset.cvKey = icon;
        if (button?.hasAttribute('data-danger')) key.setAttribute('data-destructive', '');
        key.style.setProperty('--cv-symbol', 'var(--cv-icon-' + icon + ')');
        key.textContent = label;
        key.addEventListener('click', event => {
          event.stopPropagation();
          if (popup !== p || !key.isConnected || location.hash !== p.route || !p.row.isConnected || !p.trigger.isConnected) return;
          if (!p.validate?.()) return;
          if (icon === 'more') render(page+1);
          else if (icon === 'back') render(page-1);
          else if (icon === 'text') select();
          else if (button.isConnected && !button.disabled && menu.contains(button)) {
            if (icon === 'quote') revealQuote(p.row);
            button.click();
          }
        });
        grid.append(key);
      }
      position();
      if (grid.isConnected) grid.focus({preventScroll:true});
    }
    grid.addEventListener('keydown', event => {
      if (event.key === 'Escape' && page) {
        event.preventDefault();
        event.stopPropagation();
        return render(page-1);
      }
      const keys = [...grid.children];
      const i = keys.indexOf(document.activeElement);
      const n = keys.length;
      const target = {Tab:event.shiftKey ? (i <= 0 ? n-1 : i-1) : i+1, ArrowLeft:i-1, ArrowRight:i+1,
        ArrowDown:i+columns, ArrowUp:i-columns, Home:0, End:n-1}[event.key];
      if (typeof target !== 'number') return;
      event.stopPropagation();
      event.preventDefault();
      keys[(target+n)%n].focus({preventScroll:true});
    });
    grid.addEventListener('touchstart', event => {
      trackDrag(event, grid, dx => {
        const step = dx < 0 ? 1 : -1;
        grid.style.setProperty('--cv-pan', Math.sign(dx)*Math.min(12, Math.abs(dx)/5)+'px');
        return !!pages[page+step] && Math.abs(dx) >= 36;
      }, () => grid.style.removeProperty('--cv-pan'), dx => render(page+(dx < 0 ? 1 : -1)));
    }, {passive:true});
    const position = () => {
      if (popup !== p) return;
      const b = p.bubble.getBoundingClientRect(), s = stream.getBoundingClientRect();
      const l = layer.getBoundingClientRect(), w = grid.offsetWidth, h = grid.offsetHeight;
      const top = Math.max(s.top, l.top)+6, bottom = Math.min(s.bottom, l.bottom)-6;
      if (l.width && (bottom - top < h + 24 || l.width < w + 12)) return fallback();
      const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
      const x = clamp(b.left + p.dx, b.left + 12, b.right - 12);
      const y = clamp(b.top + p.dy, top, bottom);
      const left = clamp(x-w/2, l.left+9, l.right-w-9);
      const fitsAbove = b.top - top >= h+10, fitsBelow = bottom - b.bottom >= h+10;
      const above = fitsAbove || (!fitsBelow && y-top >= bottom-y);
      const anchor = fitsAbove || fitsBelow ? (above ? b.top : b.bottom) : y;
      grid.style.left = Math.round(left-l.left) + 'px';
      grid.style.top = Math.round(clamp(above ? anchor-h-10 : anchor+10, top, bottom-h)-l.top) + 'px';
      grid.style.setProperty('--cv-tip', clamp(x-left, 18, w-18) + 'px');
      grid.toggleAttribute('data-below', !above);
    };
    const observer = new ResizeObserver(position);
    p.detach = () => {
      observer.disconnect();
      stream.removeEventListener('scroll', position);
      grid.remove();
      layer.removeAttribute('data-cv-popup');
    };
    layer.setAttribute('data-cv-popup', '');
    layer.append(grid);
    render(0);
    if (popup !== p || !grid.isConnected) return;
    observer.observe(layer);
    observer.observe(stream);
    observer.observe(grid);
    stream.addEventListener('scroll', position, {passive:true});
    requestAnimationFrame(() => { if (popup === p && grid.isConnected) grid.focus({preventScroll:true}); });
  }

  // A fold is an explicit reading action. The web app normally follows
  // increases in height when pinned to the latest message. Restore the
  // visible start after its ResizeObserver, without changing future scrolls.
  let cancelFold = null;
  function rememberFold(event) {
    cancelFold?.();
    const toggle = event.target.closest?.('[data-phone-part=fold][aria-expanded=false]');
    const msg = toggle?.closest('[data-msg-id]');
    const stream = msg?.closest('[data-phone-part=stream]');
    if (!stream || !chatLink || chatCovered() || !stream.clientHeight) return;
    const route = location.hash;
    const offset = () => msg.getBoundingClientRect().top - stream.getBoundingClientRect().top;
    const before = offset(), height = msg.offsetHeight;
    const restore = () => {
      cancelFold?.();
      if (disposed || !msg.isConnected || route !== location.hash || msg.offsetHeight <= height) return;
      const delta = offset() - Math.min(before, Math.max(0, stream.clientHeight - 180));
      if (Math.abs(delta) > 1) stream.scrollTop += delta;
    };
    const token = requestAnimationFrame(() => {
      // The second frame also covers a short thread without a scroll range
      // before the user opened the last message.
      const next = requestAnimationFrame(restore);
      cancelFold = () => { cancelAnimationFrame(next); cancelFold = null; };
    });
    cancelFold = () => { cancelAnimationFrame(token); cancelFold = null; };
  }

  // Only the shortcut grid and message gestures not handled by React use this tracker.
  // Claim only a clear one-finger drag and leave native edge navigation alone.
  let stopDrag = null;
  function trackDrag(event, root, draw, reset, commit, accept = () => true) {
    if (!event.isTrusted || event.touches.length !== 1 || stopDrag || !media.matches ||
        window.getSelection()?.isCollapsed === false || zoomed()) return;
    const {identifier, clientX:x, clientY:y} = event.touches[0];
    if (x < 28 || x > innerWidth-28) return;
    const route = location.hash, width = innerWidth;
    // The previous quote can still be raising the keyboard during this
    // swipe. A change in height alone doesn't invalidate horizontal travel.
    function resized() {
      if (!root.matches('[data-msg-id]') || width !== innerWidth || !media.matches || zoomed()) stop();
    }
    let locked = false, ticked = false, direction = 0;
    const stop = () => {
      stopDrag = null;
      window.removeEventListener('touchmove', move, true);
      window.removeEventListener('touchend', end, true);
      window.removeEventListener('resize', resized);
      window.removeEventListener('hashchange', stop);
      document.removeEventListener('visibilitychange', stop);
      if (locked) reset();
    };
    function track(e, t) {
      if (!t || identifier !== t.identifier || !root.isConnected || route !== location.hash ||
          zoomed() || window.getSelection()?.isCollapsed === false) return stop();
      const dx = t.clientX-x, dy = t.clientY-y;
      const delta = dx, cross = Math.abs(dy);
      if (!locked) {
        if (e.timeStamp - event.timeStamp > 365) return stop();
        if (Math.max(Math.abs(delta), cross) < 9) return;
        if (!accept(delta) || Math.abs(delta) < cross*1.35) return stop();
        clearHold();
        locked = true;
        direction = Math.sign(delta);
      }
      if (cross > Math.max(34, Math.abs(delta)*.9)) return stop();
      if (e.cancelable) e.preventDefault();
      const ready = draw(direction * delta > 0 ? delta : 0);
      if (ready && !ticked) {
        ticked = true;
        port.postMessage({version:1, documentID, event:'swipeReady'});
      }
      return ready ? delta : 0;
    }
    function move(e) {
      if (e.touches.length !== 1) return stop();
      track(e, e.touches[0]);
    }
    function end(e) {
      const delta = !e.touches.length && e.changedTouches.length === 1 && track(e, e.changedTouches[0]);
      if (stopDrag === stop) stop();
      if (delta) commit(delta);
    }
    stopDrag = stop;
    window.addEventListener('touchmove', move, {capture:true, passive:false});
    window.addEventListener('touchend', end, {capture:true, passive:false});
    window.addEventListener('resize', resized);
    window.addEventListener('hashchange', stop);
    document.addEventListener('visibilitychange', stop);
  }

  // A compact draft normally shows only the primary source. Keep its order
  // intact and reveal the exact chip selected, including a repeat selection.
  // Match the selected message by ID, even if the user changes the language.
  let quoteObserver = null, quoteTimer = 0, highlighted = null;
  function clearQuoteFeedback() {
    quoteObserver?.disconnect();
    quoteObserver = null;
    clearTimeout(quoteTimer);
    highlighted?.removeAttribute('data-cv-quoted');
    highlighted = null;
  }
  function revealQuote(row) {
    const id = row.dataset.msgId;
    const composer = part(row.closest('[data-phone-conversation]'), 'composer');
    if (!id || !composer) return;
    clearQuoteFeedback();
    const route = location.hash;
    const find = () => [...composer.querySelectorAll('[data-quote-id]')].find(c => c.dataset.quoteId === id);
    const repeat = !!find();
    // WebKit can defer animation frames while the keyboard is appearing.
    // Wait for React to insert the chip, not a fixed number of frames.
    let expanded = false;
    function show() {
      if (quoteObserver !== pending) return;
      if (disposed || location.hash !== route || !composer.isConnected) return clearQuoteFeedback();
      const chip = find();
      if (!chip && !expanded) {
        const toggle = composer.querySelector('button[data-phone-action=sources][aria-expanded=false]');
        if (toggle) {
          expanded = true;
          toggle.click();
        }
      } else if (chip) {
        clearQuoteFeedback();
        const strip = chip.parentElement;
        const box = chip.getBoundingClientRect(), bounds = strip.getBoundingClientRect();
        if (box.right > bounds.right) strip.scrollLeft += box.right - bounds.right;
        else if (box.left < bounds.left) strip.scrollLeft -= bounds.left - box.left;
        highlighted = chip;
        chip.dataset.cvQuoted = repeat ? 'repeat' : 'added';
        quoteTimer = setTimeout(clearQuoteFeedback, 1300);
      }
    }
    const pending = new MutationObserver(show);
    quoteObserver = pending;
    pending.observe(composer, {childList:true, subtree:true});
    quoteTimer = setTimeout(clearQuoteFeedback, 900);
    // React need not change the DOM when the user selects the same row.
    queueMicrotask(show);
  }
  function dragBubble(event, bubble, inlineMedia = false) {
    const row = bubble.parentElement;
    if (!['incoming','outgoing'].includes(row.dataset.messageDirection)) return;
    const sign = row.dataset.messageDirection === 'incoming' ? 1 : -1;
    const quote = rowAction(row, 'quote');
    const menu = rowAction(row, 'message');
    if (!menu && !quote) return;
    const {clientX:x, clientY:y} = event.touches[0];
    const hint = document.createElement('span');
    hint.className = 'cv-swipe-hint';
    hint.setAttribute('aria-hidden','true');
    const quoting = dx => dx * sign > 0;
    // React excludes links and thumbnail buttons even on swipe-enabled
    // rows. Keep normal text with React, and yield if a future page
    // starts handling the same media drag.
    const webQuote = !inlineMedia && row.hasAttribute('data-quote-swipe');
    trackDrag(event, row, dx => {
      if (inlineMedia && row.hasAttribute('data-drag')) return false;
      const reply = quoting(dx);
      if (!dx) {
        row.style.removeProperty('--cv-slide');
        hint.remove();
        return false;
      }
      if (!hint.isConnected) {
        hint.style.top = (y-row.getBoundingClientRect().top)+'px';
        row.append(hint);
      }
      row.style.setProperty('--cv-slide', Math.min(64, Math.max(-64, dx))+'px');
      row.setAttribute('data-cv-slide', dx > 0 ? 'right' : 'left');
      hint.style.setProperty('--cv-symbol', reply ? 'var(--cv-icon-quote)' : 'var(--cv-icon-more)');
      const ready = Math.abs(dx) >= 46;
      hint.toggleAttribute('data-ready', ready);
      return ready;
    }, () => {
      hint.remove();
      row.style.removeProperty('--cv-slide');
      row.removeAttribute('data-cv-slide');
    }, dx => {
      if (!chatLink || chatCovered() || popup || !bubble.isConnected || row.hasAttribute('data-drag')) return;
      if (!quoting(dx)) showBubbleMenu(bubble, x, y);
      else if (quote?.isConnected && (inlineMedia || !row.hasAttribute('data-quote-swipe'))) {
        revealQuote(row);
        quote.click();
      }
    }, dx => quoting(dx) ? !webQuote && !!quote : !!menu);
  }
  // React owns panel dismissal and image swipes, including zoom and edit state.
  function startDrag(event) {
    const target = event.target;
    if (modal()) return;
    // Only horizontal motion may take over these two inline targets. Taps,
    // long presses, player controls and full-screen images keep their native actions.
    // Thumbnails are siblings of the text bubble, even on image-only rows.
    const thumb = target.closest('button[data-phone-part=thumbnail]');
    const surface = thumb || target.closest('[data-phone-preview=body] a[href]');
    const bubble = bubbleAt(surface?.parentElement || target, !!thumb);
    if (bubble) dragBubble(event, bubble, !!surface);
  }

  let contact = null;
  function beginTouch(event) {
    cancelFold?.();
    stopDrag?.();
    if (event.isTrusted && event.touches.length === 1 && event.target?.closest) startDrag(event);
    startHold(event);
    contact = null;
    if (!nativeBar || !event.isTrusted || event.touches.length !== 1 || modal()) return;
    const row = event.target.closest?.('[data-msg-id][data-quote-swipe],[data-phone-row]');
    const editor = document.activeElement;
    const keyboard = chatLink && editor?.matches('[data-phone-part=composer] textarea') &&
      event.target.closest?.('[data-phone-conversation] [data-phone-part=stream]') && !event.target.closest('pre,code,textarea,input,video');
    if (!row && !keyboard) return;
    const {clientX:x, clientY:y, identifier} = event.touches[0];
    contact = {row, editor: keyboard ? editor : null, x, y, identifier, width:innerWidth, ticked:false};
  }
  function resizeTouch() {
    if (!contact) return;
    if (contact.width !== innerWidth || !media.matches || zoomed()) return cancelTouch();
    // Some cached web builds discard even an armed quote on every resize.
    // Capture readiness before their resize listener removes the marker.
    if (contact.row?.matches('[data-msg-id][data-quote-swipe][data-drag=ready]')) contact.recover = true;
  }
  function endTouch(event) {
    clearHold();
    const start = contact;
    contact = null;
    if (start?.row?.matches('[data-msg-id][data-quote-swipe]') && event.isTrusted &&
        !event.touches.length && event.changedTouches.length === 1) {
      const {clientX, clientY, identifier} = event.changedTouches[0];
      const row = start.row;
      const direction = row.dataset.messageDirection;
      const inward = (clientX - start.x) * (direction === 'incoming' ? 1 : direction === 'outgoing' ? -1 : 0);
      if (identifier === start.identifier && inward >= 52 && Math.abs(clientY - start.y) < inward * .85) {
        // An active web handler will commit later in this same event.
        if (row.dataset.drag === 'ready') revealQuote(row);
        else if (start.recover && !row.hasAttribute('data-drag') && row.isConnected &&
            chatRoute === location.hash && !event.defaultPrevented && bubbleAt(event.target)?.parentElement === row) {
          const button = rowAction(row, 'quote');
          if (button) { revealQuote(row); button.click(); }
        }
      }
    }
    if (!start?.editor || start.ticked || !event.isTrusted || event.touches.length ||
        event.changedTouches.length !== 1 || document.activeElement !== start.editor ||
        modal() || window.getSelection()?.isCollapsed === false) return;
    const {clientX:x, clientY:y} = event.changedTouches[0];
    const composer = start.editor.closest('[data-phone-part=composer]');
    if (composer && y - start.y > Math.max(72, 2 * Math.abs(x - start.x)) &&
        y >= composer.getBoundingClientRect().top - 24) start.editor.blur();
  }
  function cancelTouch(event) {
    // A textarea yielding focus during a swipe isn't the window leaving
    // the foreground. Its blur also reaches our capture listener.
    if (event?.type === 'blur' && event.target !== window) return;
    stopDrag?.(); clearHold(); contact = null;
  }

  // WebKit may discard the scroll offset of a display:none sidebar. Capture
  // it before React hides the list. React handles the task list separately.
  const positions = new WeakMap();
  // Fixed destinations only. The web app owns settings and authorization.
  const personalSettings = new Map([['profile', 'account'], ['agents', 'agents'], ['tokens', 'tokens'],
    ['steward', 'steward'], ['backup', 'status']]);
  function savePosition(sidebar, scope) {
    const list = listFor(sidebar, 'chats');
    if (!list) return;
    positions.set(sidebar, {
      top: Math.max(0, list.scrollTop), scope, archived: list.dataset.listState === 'archive'
    });
  }
  // The transparent edge can still receive taps in WebKit. Drop only a
  // pointer click on a faded row. Vertical drags and keyboard activation
  // are left to the underlying scroll view and the page, respectively.
  function followLink(event) {
    if (event.detail > 0 && ['chats','tasks'].includes(html.dataset.cvIphone)) {
      const list = event.target.closest?.('[data-phone-navigation] [data-phone-list]');
      if (list) {
        const space = parseFloat(html.style.getPropertyValue('--cv-dock-space')) || 88;
        if (event.clientY >= list.getBoundingClientRect().bottom - space + 8) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
    }
    const link = event.target.closest?.('[data-phone-list=chats] a[href],[data-phone-part=search-all]');
    if (!link || !html.hasAttribute('data-cv-iphone')) return;
    const current = controls();
    if (!current?.sidebar.contains(link)) return;
    savePosition(current.sidebar, current.state.scope);
    if (link.matches('a[data-conversation-id]') && link.hash !== location.hash && !event.metaKey && !event.ctrlKey &&
        !event.shiftKey && !event.altKey && current.state.mode === 'chats') pushChat(current);
  }
  function clearPosition(event) {
    if (event.target.matches?.('input[data-phone-action=filter]')) {
      positions.delete(event.target.closest('[data-phone-navigation]'));
      schedule();
    }
  }

  function controls() {
    if (!media.matches || !style.sheet) return null;
    const layout = unique(document, '[data-phone-layout]');
    if (layout?.dataset.phoneLayout !== '1' || !['detail','list'].includes(layout.dataset.phoneMain)) return null;
    if (layout !== compatibleLayout) {
      if (getComputedStyle(html).getPropertyValue('--cv-phone-layout').trim() !== '1') return null;
      compatibleLayout = layout;
    }
    const sidebar = unique(layout, '[data-phone-navigation]');
    if (sidebar?.dataset.phoneNavigation !== '1') return null;
    // Read named controls, never infer permissions, identity or tab order from presentation.
    const actions = new Map();
    for (const el of sidebar.querySelectorAll('[data-phone-action]')) {
      const key = el.dataset.phoneAction;
      if (actions.has(key)) return null;
      actions.set(key, el);
    }
    const {space, account, chats, tasks, search, create, filter, clip} = Object.fromEntries(actions);
    if (![space, account, create, chats, tasks].every(el => el?.matches('button')) ||
        (clip && !clip.matches('button')) || !search?.matches('a[href]') || !filter?.matches('input') ||
        !chats?.hasAttribute('aria-pressed') || !tasks?.hasAttribute('aria-pressed') ||
        chats.getAttribute('aria-pressed') === tasks.getAttribute('aria-pressed')) return null;
    const hash = location.hash;
    const scope = hash.match(/^#\/w\/(\d{1,16})(?:\/|$)/)?.[1] || '';
    // The URL can change before React commits the new space and its permissions.
    // Check the rendered, scoped link too, including when switching between teams.
    const settled = scope
      ? space.dataset.spaceId === scope && search.hash === '#/w/' + scope + '/search'
      : !hash.startsWith('#/w/') && space.dataset.spaceId === 'personal' && search.hash === '#/search';
    const personal = settled && !scope;
    const active = tasks.getAttribute('aria-pressed') === 'true';
    const list = layout.dataset.phoneMain === 'list' || sidebar.hasAttribute('data-keep-filtered-list');
    // Only global search belongs in the dock. A scoped search must keep
    // its route back to the conversation or library that opened it.
    const back = !list && settled && hash.split('?')[0] === search.hash
      ? part(layout, 'search-back') : null;
    const globalSearch = back && back.hash === search.hash.slice(0, -'search'.length);
    // The first settings visit may load its React chunk after the route
    // changes. Preserve My until the page mounts and when navigating back.
    const settings = !list && (hash.startsWith(search.hash.slice(0, -'search'.length) + 'settings/') ||
      unique(layout, '[data-phone-settings]'));
    const blocked = !!document.querySelector('[aria-modal=true],.menu-layer,.dialog-backdrop,.space-switcher-menu,[data-phone-part=selection]') ||
      !!document.activeElement?.matches('input,textarea,[contenteditable=true]');
    // During Back the hash can already be home while React still shows the child.
    if (profileHome && (!settled || search.hash !== profileHome + 'search' ||
        (hash === profileHome ? list : !/^#\/(?:w\/\d+\/)?(?:library$|help(?:[/?]|$))/.test(hash)))) profileHome = '';
    const count = Number(tasks.dataset.attention);
    const profile = part(sidebar, 'profile');
    const reminder = personal ? profile?.dataset : null;
    const available = key => settled && !!profile && !!actions.get(key)?.matches('button:enabled') &&
      profile.contains(actions.get(key));
    const state = {
      version: 1, documentID, mode: settings ? 'settings' : !list ? (globalSearch && !blocked ? 'search' : 'detail')
        : blocked ? 'covered' : active ? 'tasks' : 'chats',
      dark: html.dataset.theme === 'dark' || (html.dataset.theme !== 'light' && appearance.matches),
      scope: !settled ? 'shared-pending' : personal ? 'personal' : 'shared-' + scope,
      count: Number.isFinite(count) ? Math.min(9999, Math.max(0, count)) : 0,
      canCreate: settled && !create.disabled, canClip: settled && !!clip && !clip.disabled && !create.disabled,
      canArchive: available('archive'), canLogout: available('logout'),
      stewardNeeds: Math.min(9999, Math.max(0, Number(reminder?.stewardNeeds) || 0)),
      stewardPending: reminder?.stewardPending === 'true', backupDue: reminder?.backupDue === 'true',
      profileDetail: !list && !!profileHome
    };
    return {state, filter, space, account, search, back, create, clip, chats, tasks, sidebar, layout,
      archive: actions.get('archive'), logout: actions.get('logout')};
  }
  // Reuse the actual permission-filtered links, forms and
  // back route. The directory and the detail share a single navigation row.
  let settingsUI = null, settingsVisit = null, requestedIndex = '';
  const modal = () => !!document.querySelector('[aria-modal=true],dialog[open],.menu-layer,.dialog-backdrop,.space-switcher-menu');
  let photo = null;
  function avatarInput() {
    if (!nativeBar || location.hash !== '#/settings/account' || modal() || !settingsParts() ||
        settingsUI?.current.scope !== 'personal' || settingsUI?.current.settingsPage !== 'account') return null;
    const row = unique(document, '[data-phone-settings][data-cv-native]:not([data-cv-index]) [data-phone-profile=avatar]');
    const input = unique(row, 'input[type=file][data-phone-action=avatar]');
    return input && !input.disabled && input.accept.split(',').includes('image/jpeg') ? input : null;
  }

  // The picker only opens on a physical tap on the profile picture. The
  // ordinary file input remains available for Files and the camera.
  function requestAvatar(event) {
    const input = avatarInput();
    if (!event.isTrusted || !input || photo) return;
    photo = { input, ticket: crypto.randomUUID() };
    schedule();
  }

  // Avoid rewriting accessibility attributes on every sync.
  function setLabel(element, value) {
    if (element.getAttribute('aria-label') !== value) element.setAttribute('aria-label', value);
  }

  function settingsParts() {
    const root = unique(document, '[data-phone-settings]');
    if (root?.dataset.phoneSettings !== '1') return null;
    const {settingsTab: tab, settingsTitle: name, settingsDirectory: all} = root.dataset;
    const route = location.hash.split('?')[0];
    if (!tab || !/^[a-z][a-z0-9-]{0,32}$/.test(tab) || !route.endsWith('/settings/' + tab) ||
        !name || !all || name.length > 80 || all.length > 80) return null;
    const heading = part(root, 'settings-heading'), back = part(root, 'settings-back');
    const links = part(root, 'settings-tabs'), help = part(root, 'settings-help');
    if (!heading || !heading.contains(back) || !back?.matches('a[href]') || !links ||
        help?.getAttribute('href') !== '#/help' || !part(root, 'settings-content')) return null;
    return {root, heading, back, links, help, route, tab, name, all};
  }
  function updateSettings(state) {
    // The hash can advance a frame before React commits the selected tab.
    // Detach stale controls immediately, but keep the return destination for
    // this visit until the user leaves settings or changes workspace.
    const inSettings = state.mode === 'settings' && state.scope !== 'shared-pending' &&
      /^#\/(?:w\/\d+\/)?settings\//.test(location.hash);
    if (!inSettings || settingsVisit?.scope !== state.scope) settingsVisit = null;
    const view = inSettings ? settingsParts() : null;
    if (requestedIndex && location.hash !== requestedIndex) requestedIndex = '';
    if (settingsUI && (!view || !settingsVisit || ['root','heading','links','back','help'].some(key => view[key] !== settingsUI[key]))) {
      settingsUI.dispose();
      settingsUI = null;
    }
    if (!view) return;
    const {root, heading, back, links, help} = view;
    if (!settingsUI) {
      const title = document.createElement('button');
      title.type = 'button';
      title.className = 'cv-settings-title';
      const backLabel = back.getAttribute('aria-label');
      back.setAttribute('aria-label', html.lang.startsWith('zh') ? '返回' : 'Back');
      const visit = settingsVisit ??= {
        scope:state.scope, fromIndex:!!requestedIndex, index:!!requestedIndex, route:view.route
      };
      requestedIndex = '';
      const {fromIndex} = visit;
      const camera = document.createElement('button');
      camera.className = 'cv-pick-photo';
      camera.type = 'button';
      camera.addEventListener('click', requestAvatar);
      function render() {
        const {current, view: {route: next, tab, name, all}} = settingsUI;
        if (visit.route !== next) { visit.index = false; visit.route = next; }
        const {index} = visit;
        const text = index ? all : name;
        const useNative = nativeBar && current.scope === 'personal';
        root.toggleAttribute('data-cv-native', useNative);
        if (useNative) {
          current.settingsPage = index ? 'index' : tab;
          current.settingsTitle = text;
          current.settingsBlocked = modal();
        }
        if (title.textContent !== text) title.textContent = text;
        setLabel(title, index ? all : text + ' · ' + all);
        if (title.getAttribute('aria-expanded') !== String(index)) title.setAttribute('aria-expanded', String(index));
        if (title.disabled !== index) title.disabled = index;
        root.dataset.cvSettings = tab;
        root.toggleAttribute('data-cv-index', index);
        root.toggleAttribute('data-cv-team', current.scope !== 'personal');
        root.toggleAttribute('data-cv-dark', current.dark);
        if (current.scope !== 'personal') links.dataset.cvSpace = root.dataset.settingsSpace || '';
        else links.removeAttribute('data-cv-space');
      }
      function show(value) {
        visit.index = value;
        render();
        schedule();
        const focus = visit.index ? links.querySelector('[aria-current="page"]') : title;
        focus?.focus({preventScroll:true});
        if (visit.index) focus?.scrollIntoView({block:'nearest'});
      }
      function goBack(event) {
        if (visit.index === fromIndex) return;
        event.preventDefault();
        event.stopPropagation();
        show(fromIndex);
      }
      function select(event) {
        if (!visit.index || !event.target.closest('a[href]')) return;
        show(false);
      }
      title.addEventListener('click', () => show(true));
      back.addEventListener('click', goBack);
      links.addEventListener('click', select);
      heading.append(title);
      settingsUI = {root, heading, links, render, back, title, help, camera, dispose() {
        camera.remove();
        root.removeAttribute('data-cv-native');
        back.removeEventListener('click', goBack);
        if (backLabel === null) back.removeAttribute('aria-label');
        else back.setAttribute('aria-label', backLabel);
        links.removeEventListener('click', select);
        links.removeAttribute('data-cv-space');
        title.remove();
        root.removeAttribute('data-cv-settings');
        root.removeAttribute('data-cv-index');
        root.removeAttribute('data-cv-team');
        root.removeAttribute('data-cv-dark');
      }};
    }
    settingsUI.current = state;
    settingsUI.view = view;
    settingsUI.render();
    const input = state.settingsPage === 'account' && typeof DataTransfer === 'function' &&
      typeof window.crypto?.randomUUID === 'function' ? avatarInput() : null;
    const camera = settingsUI.camera;
    if (input) {
      const row = input.closest('[data-phone-profile=avatar]');
      setLabel(camera, html.lang.startsWith('zh') ? '从系统相册选择头像' : 'Choose profile picture from Photos');
      if (camera.parentElement !== row) row.append(camera);
    } else if (camera.isConnected) camera.remove();
    if (photo && input === photo.input) state.avatarTicket = photo.ticket;
  }

  // Only the unfiltered personal sidebar can seed the next launch. Avoid
  // touching .conv-sub, which can contain message previews or unsent drafts.
  let recentKey = '', recentList = null, recentDirty = true;
  function personalList(c) {
    if (!nativeBar || c?.state.mode !== 'chats' || c.state.scope !== 'personal' || c.filter.value) return null;
    const list = listFor(c.sidebar, 'chats');
    return ['ready','empty'].includes(list?.dataset.listState) ? list : null;
  }
  // Read only the fields the page marked for its native read-only preview.
  function previewText(root, field) {
    return unique(root, '[data-phone-preview="' + field + '"]')?.textContent.trim() || '';
  }
  function personalLinks(list) {
    return list.querySelectorAll('a[data-conversation-id]');
  }
  // React reports loading, error and empty separately. Only a confirmed
  // empty response can clear a previously saved list.
  let lastTasks = '', scannedTasks = null, tasksDirty = true;
  function taskList(c) {
    if (!nativeBar || c?.state.mode !== 'tasks' || c.filter.value) return null;
    const list = listFor(c.sidebar, 'tasks');
    return ['ready','empty','loading'].includes(list?.dataset.listState) ? list : null;
  }
  function syncTasks(c, list) {
    if (!list || c.state.scope !== 'personal' || c.state.taskLoading) {
      lastTasks = '';
      scannedTasks = null;
      return;
    }
    if (scannedTasks === list && !tasksDirty) return;
    scannedTasks = list;
    tasksDirty = false;
    const rows = [];
    if (list.dataset.listState === 'ready') {
      const links = list.querySelectorAll('a[data-task-id]');
      if (!links.length) return;
      for (const a of links) {
        const link = a.getAttribute('href')?.match(/^#\/c\/(conv_[A-Za-z0-9_-]{1,91})\/w\/(wi_[A-Za-z0-9_-]{1,90})$/);
        if (!link || link[2] !== a.dataset.taskId) return;
        const title = previewText(a, 'title');
        if (!title || title.length > 512) return;
        const status = unique(a, '[data-phone-status]')?.dataset.phoneStatus || '';
        rows.push({title, status:status.length <= 80 ? status : ''});
        if (rows.length === 20) break;
      }
    }
    // Do not persist questions, excerpts, results, hrefs or action buttons.
    const key = JSON.stringify(rows);
    if (key === lastTasks) return;
    lastTasks = key;
    port.postMessage({version:1, documentID, event:'taskPage', rows});
  }
  // Only a task selected from the personal list may request a native preview.
  // A changed hash can precede React's commit. Check both rendered links and
  // the heading before associating text with a route. Never inspect forms.
  let detailRoute = '', detailSignature = '', detailNode = null;
  function syncDetail(c) {
    if (!nativeBar) return;
    const match = c?.state.mode === 'detail' && c.state.scope === 'personal' &&
      location.hash.match(/^#\/c\/(conv_[A-Za-z0-9_-]{1,91})\/w\/(wi_[A-Za-z0-9_-]{1,90})$/);
    if (!match && !detailRoute) return;
    const chat = match ? unique(c.layout, '[data-phone-conversation]') : null;
    const panel = part(chat, 'tasks');
    const tasks = panel && listFor(c.sidebar, 'tasks');
    const row = tasks?.dataset.listState === 'ready' && unique(tasks, 'a[data-task-id][aria-current="page"]');
    const title = row && previewText(row, 'title');
    const valid = title && title.length <= 512 && !c.filter.value &&
      row.hash === match[0] && row.dataset.taskId === match[2] && chat.dataset.phoneConversation === match[1] &&
      part(chat, 'chat-search')?.hash === '#/search?c=' + match[1];
    const route = valid ? match[0] : '';
    const send = data => port.postMessage({version:1, documentID, event:'taskDetail', ...data});
    if (detailRoute && detailRoute !== route) {
      detailRoute = detailSignature = '';
      detailNode = null;
      send({phase:'close'});
    }
    if (!route) return;
    const item = {conversation:match[1], id:match[2], title};
    const pending = part(panel, 'task-pending');
    if (pending?.dataset.taskId === item.id && previewText(pending, 'title') === title &&
        !document.querySelector('[aria-modal=true]:not([data-phone-part=tasks]),.menu-layer,.dialog-backdrop')) {
      if (detailNode === pending && detailRoute === route && detailSignature === title) return;
      detailRoute = route;
      detailNode = pending;
      detailSignature = title;
      send({...item, phase:'loading', top:Math.ceil(pending.getBoundingClientRect().bottom) + 10});
      return;
    }
    if (route !== detailRoute) return;
    const detail = part(panel, 'task-detail');
    if (detail?.dataset.taskId !== item.id || previewText(detail, 'title') !== title) {
      send({...item, phase:panel.querySelector('[role=alert]') ? 'failed' : 'close'});
      detailRoute = detailSignature = '';
      detailNode = null;
      return;
    }
    if (detail === detailNode && !detailDirty) return;
    detailDirty = false;
    const clipped = field => {
      const text = previewText(detail, field);
      return text.length <= 4096 ? text : text.slice(0,4095).replace(/[\uD800-\uDBFF]$/, '') + '…';
    };
    const body = {question:clipped('question'), result:clipped('result'), instruction:clipped('instruction')};
    const signature = JSON.stringify(body);
    if (detail === detailNode && detailSignature === signature) return;
    detailNode = detail;
    detailSignature = signature;
    send({...item, phase:'ready', ...body});
  }
  let detailDirty = false;

  function syncRecents(c) {
    if (!nativeBar) return;
    const list = personalList(c);
    // Only an acknowledged, unfiltered response is eligible for the cache.
    if (!list && c?.state.scope === 'personal' && (c.filter.value ||
        ['archive','filtered'].includes(listFor(c.sidebar, 'chats')?.dataset.listState))) {
      recentList = listFor(c.sidebar, 'chats');
      recentDirty = false;
      return;
    }
    if (list && list === recentList && !recentDirty) return;
    recentDirty = false;
    recentList = list;
    let event, rows;
    if (!c && document.querySelector('.login-page')) event = 'signedOut';
    else if ((!c && document.querySelector('#root > .splash .route-feedback [role=alert]')) ||
             (c?.state.mode === 'chats' && listFor(c.sidebar, 'chats')?.dataset.listState === 'error')) event = 'listFailed';
    else if (list) {
      rows = [];
      for (const a of personalLinks(list)) {
        const id = a.getAttribute('href')?.match(/^#\/c\/(conv_[A-Za-z0-9_-]{1,91})$/)?.[1];
        const title = previewText(a, 'title');
        if (!id || a.dataset.conversationId !== id || !title || title.length > 300 || a.target || a.origin !== location.origin ||
            a.pathname !== location.pathname || a.search !== location.search) continue;
        const messages = Number(a.dataset.messageCount), files = Number(a.dataset.fileCount);
        const row = {id, title, locked: a.dataset.private === 'true'};
        if (Number.isSafeInteger(messages) && messages >= 0) row.messages = messages;
        if (Number.isSafeInteger(files) && files > 0) row.files = files;
        rows.push(row);
        if (rows.length === 40) break;
      }
      if (rows.length || list.dataset.listState === 'empty') event = 'recents';
      else event = 'listUnsupported';
    }
    if (!event) { recentKey = ''; return; }
    const key = event + JSON.stringify(rows);
    if (key === recentKey) return;
    recentKey = key;
    port.postMessage({version:1, documentID, event, ...(rows && {rows})});
  }

  // A hash may change one render before React replaces the old stream. Require
  // the rendered search link, back link and personal route to agree.
  function personalThread(c, back) {
    if (!back?.isConnected || c?.state.scope !== 'personal') return '';
    const id = location.hash.match(/^#\/c\/(conv_[A-Za-z0-9_-]{1,91})$/)?.[1];
    const chat = back.closest('[data-phone-conversation]');
    const search = part(chat, 'chat-search');
    return id && chat?.dataset.phoneConversation === id && search?.hash === '#/search?c=' + id ? id : '';
  }

  let activeThread = '', threadKey = '', threadTimer = 0, waitingForThread = false;
  function updateThread(id) {
    if (id === activeThread) return;
    clearTimeout(threadTimer);
    activeThread = id;
    threadKey = '';
    waitingForThread = false;
    if (id) publishThread();
  }
  function publishThread() {
    const id = activeThread;
    if (disposed || !id) return;
    const current = controls();
    if (personalThread(current, chatLink) !== id || chatTarget(current) !== chatLink) return;
    const stream = part(chatLink.closest('[data-phone-conversation]'), 'stream');
    if (!stream || stream.querySelector('[data-message-editing]')) return;
    const state = stream.dataset.threadState;
    const waiting = state === 'loading';
    // A warm React snapshot can be displayed immediately but must not renew
    // the native cache lifetime before the server confirms the current page.
    const event = waiting ? 'threadLoading' : state === 'refreshing' ? 'threadVisible'
      : ['ready','empty'].includes(state) ? 'thread' : 'threadFailed';
    const result = {version:1, documentID, event, id};
    if (event === 'thread') {
      const rows = stream.querySelectorAll('[data-msg-id]');
      if ((rows.length === 0) !== (state === 'empty')) return;
      result.lines = [];
      for (let i = Math.max(0, rows.length - 30); i < rows.length; i++) {
        const row = rows[i];
        const seq = Number(row.dataset.messageSeq);
        if (!Number.isSafeInteger(seq) || seq <= 0 || (result.lines.length && result.lines.at(-1).id >= seq)) return;
        if (!['incoming','outgoing'].includes(row.dataset.messageDirection)) return;
        // React marks only the rendered body and sender. Never fall back to
        // reading a whole bubble (drafts, quotes, buttons or file metadata).
        const text = unique(row, '[data-phone-preview=body]')?.textContent || '';
        const incoming = row.dataset.messageDirection === 'incoming';
        const sender = incoming ? previewText(row, 'sender') : '';
        result.lines.push({id:seq, incoming, sender:sender.slice(0,80).replace(/[\uD800-\uDBFF]$/, ''),
          text:text.slice(0,2048).replace(/[\uD800-\uDBFF]$/, ''), clipped:text.length > 2048});
      }
    }
    const signature = JSON.stringify(result);
    if (threadKey === signature) return;
    threadKey = signature;
    waitingForThread = waiting || state === 'refreshing';
    port.postMessage(result);
  }
  function dirtyThread(records) {
    if (!activeThread || !records.some(r => {
      if (r.type === 'attributes' && !['data-phone-preview','data-message-direction','data-message-seq',
          'data-thread-state','data-message-editing'].includes(r.attributeName)) return false;
      const node = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (!node?.closest('[data-phone-part=stream]')) return false;
      if (r.type === 'attributes' || node.closest('[data-phone-preview]')) return true;
      if (r.type !== 'childList') return false;
      return [...r.addedNodes, ...r.removedNodes].some(n => n.nodeType === 1 &&
        (n.matches('[data-msg-id],[data-phone-preview]') ||
          n.querySelector('[data-msg-id],[data-phone-preview]')));
    })) return;
    clearTimeout(threadTimer);
    // The first real page replaces the read-only cover promptly. Coalesce
    // later edits and token streaming instead of crossing the bridge per token.
    threadTimer = setTimeout(publishThread, waitingForThread ? 0 : 240);
  }


  function sync() {
    if (disposed) return;
    // A tab change shows the search page first. Only tapping the input
    // should open the keyboard. Leave in-conversation autofocus alone.
    if (openingSearch) {
      const input = part(document, 'search-input');
      if (input) {
        openingSearch = false;
        if (input === document.activeElement) input.blur();
      }
    }
    let controlsNow;
    try { controlsNow = controls(); } catch (_) { controlsNow = null; }
    const state = controlsNow?.state || {version: 1, documentID, mode:'legacy'};
    if (nativeBar) {
      trackAccount(controlsNow);
      const target = chatTarget(controlsNow);
      if (target !== chatLink || chatRoute !== location.hash) {
        chatLink = target;
        chatRoute = location.hash;
        chatRevision++;
        clearQuoteFeedback();
        cancelTouch();
      }
      if (target) {
        state.chat = true;
        const thread = personalThread(controlsNow, target);
        if (thread) state.thread = thread;
        if (!chatCovered()) state.chatBack = chatRevision;
      }
    }
    // Settings can mount lazily or change tabs without changing the native mode.
    updateSettings(state);
    if (!state.avatarTicket) photo = null;
    const tasks = taskList(controlsNow);
    if (tasks?.dataset.listState === 'loading') {
      state.taskLoading = true;
    }
    const key = JSON.stringify(state);
    if (key === last) {
      syncDetail(controlsNow);
      syncTasks(controlsNow, tasks);
      syncRecents(controlsNow);
      return;
    }
    try {
      port.postMessage(state);
      if (controlsNow) html.dataset.cvUi = '1';
      else html.removeAttribute('data-cv-ui');
      html.toggleAttribute('data-cv-chat', !!state.chat);
      if (state.mode === 'detail' && motion) { /* The list is still visible behind the moving page. */ }
      else if (['legacy','detail','settings'].includes(state.mode)) html.removeAttribute('data-cv-iphone');
      else html.setAttribute('data-cv-iphone', state.mode);
      // First restore the compact header and dock padding, otherwise WebKit
      // clamps a near-end offset against a different scroll range.
      if (state.mode === 'chats') {
        const {sidebar} = controlsNow;
        const saved = positions.get(sidebar);
        if (saved) {
          positions.delete(sidebar);
          const list = listFor(sidebar, 'chats');
          if (list && saved.scope === state.scope &&
              saved.archived === (list.dataset.listState === 'archive')) list.scrollTop = saved.top;
        }
      }
      last = key;
      updateThread(state.thread || '');
      syncDetail(controlsNow);
      syncTasks(controlsNow, tasks);
      syncRecents(controlsNow);
    } catch (_) { html.removeAttribute('data-cv-iphone'); }
  }
  function schedule() {
    if (disposed || frame) return;
    frame = requestAnimationFrame(() => { frame = 0; sync(); });
  }
  function keydown(event) {
    if (html.hasAttribute('data-cv-iphone') && !event.isComposing && event.key === 'Enter' &&
        event.target.matches?.('input[data-phone-action=filter]')) {
      event.preventDefault();
      event.target.blur();
    }
  }
  const observer = new MutationObserver(records => {
    dirtyThread(records);
    if (detailNode && records.some(r => detailNode.contains(r.target) &&
        (r.type === 'childList' || r.type === 'characterData' || r.attributeName === 'data-phone-preview'))) detailDirty = true;
    if (scannedTasks && records.some(r => scannedTasks.contains(r.target))) tasksDirty = true;
    if (recentList && records.some(r => recentList.contains(r.target) &&
        ((r.type === 'childList' && (r.target === recentList ||
          r.target.closest?.('[data-conversation-id]') ||
          [...r.addedNodes, ...r.removedNodes].some(n => n.matches?.('[data-conversation-id]') ||
            n.querySelector?.('[data-conversation-id]')))) ||
         ['href','data-list-state','data-message-count','data-file-count','data-private','data-conversation-id',
          'data-phone-preview'].includes(r.attributeName) ||
         (r.type === 'characterData' && r.target.parentElement?.closest('[data-phone-preview=title]'))))) recentDirty = true;
    if (popup) refreshPopup();
    if (contact?.row && !contact.ticked && contact.row.dataset.drag === 'ready' &&
        records.some(r => r.attributeName === 'data-drag' && r.target === contact.row)) {
      contact.ticked = true;
      port.postMessage({version:1, documentID, event:'swipeReady'});
    }
    // Feedback during a drag and streaming text don't change the native bar.
    // Avoid scanning an entire long conversation on these animation frames.
    if (records.every(r => r.attributeName === 'data-drag' ||
        (r.type === 'characterData' && r.target.parentElement?.closest('[data-phone-preview=body]')) ||
        (r.type === 'childList' && r.target.matches?.('[data-msg-id]') &&
          [...r.addedNodes, ...r.removedNodes].every(n => n.matches?.('.cv-swipe-hint'))))) return;
    schedule();
  });
  observer.observe(document.body, {
    subtree:true, childList:true, characterData:true, attributes:true,
    attributeFilter:['data-phone-layout','data-phone-main','data-phone-conversation','data-phone-part','data-phone-list',
      'data-list-state','data-phone-settings','data-settings-tab','data-settings-title','data-settings-directory',
      'data-settings-space','data-message-seq','data-message-editing','data-thread-state',
      'aria-current','data-theme','class','aria-pressed','aria-modal','aria-expanded','disabled','href','data-keep-filtered-list','data-phone-navigation',
      'data-phone-status','data-message-direction','src','hidden','data-drag','role','data-account-name','data-space-id','data-attention','data-message-count',
      'data-steward-needs','data-steward-pending','data-backup-due',
      'data-file-count','data-private','data-conversation-id','data-phone-preview','data-task-id','data-phone-action','data-phone-menu','data-danger','aria-controls']
  });
  const events = ['hashchange','pageshow','focusin','focusout','resize'];
  events.forEach(event => window.addEventListener(event, schedule));
  window.addEventListener('keydown', keydown, true);
  window.addEventListener('input', clearPosition, true);
  window.addEventListener('click', followLink, true);
  const motionEvents = ['resize','visibilitychange'];
  if (nativeBar) {
    window.addEventListener('click', returnTap, true);
    motionEvents.forEach(event => window.addEventListener(event, interruptMotion, true));
  }
  if (nativeBar) window.addEventListener('click', tapBubble, true);
  const phoneEvents = {load:accountPicture, error:accountPicture, click:rememberFold, selectionchange:resetSelection,
    touchstart:beginTouch, touchmove:moveHold, touchend:endTouch, touchcancel:cancelTouch, blur:cancelTouch, resize:resizeTouch, visibilitychange:cancelTouch};
  if (nativeBar) for (const [type, handler] of Object.entries(phoneEvents))
    window.addEventListener(type, handler, {capture:true, passive:true});
  media.addEventListener('change', schedule);
  appearance.addEventListener('change', schedule);
  window.cvPhone = {
    waitingForList(id) {
      if (disposed || !nativeBar || id !== documentID || !['', '#/', '#'].includes(location.hash) ||
          document.querySelector('.login-page, [aria-modal=true], [role=alert]')) return false;
      if (document.querySelector('#root > .splash[role=status]:only-child')) return true;
      const c = controls();
      return c?.state.mode === 'chats' && c.state.scope === 'personal' && !c.filter.value &&
        listFor(c.sidebar, 'chats')?.dataset.listState === 'loading';
    },
    openRecent(target, id) {
      if (disposed || id !== documentID || !/^conv_[A-Za-z0-9_-]{1,91}$/.test(target)) return false;
      const list = personalList(controls());
      if (!list) return false;
      const link = unique(list, 'a[data-conversation-id="' + target + '"]');
      if (link?.getAttribute('href') !== '#/c/' + target) return false;
      if (!link || link.dataset.conversationId !== target || link.origin !== location.origin || link.pathname !== location.pathname ||
          link.search !== location.search || link.target) return false;
      link.click();
      return true;
    },
    profile(revision, id) {
      if (!nativeBar || disposed || id !== documentID || !identity || revision !== profileRevision) return null;
      const c = controls();
      trackAccount(c);
      if (!identity || revision !== profileRevision || !['chats','tasks'].includes(c?.state.mode)) return null;
      const {name, image, loaded} = identity;
      if (!loaded) return {name};
      try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 128;
        canvas.getContext('2d').drawImage(image, 0, 0, 128, 128);
        return {name, thumbnail:canvas.toDataURL('image/png').split(',')[1]};
      } catch (_) { return {name}; }
    },
    chatBack(revision, id) {
      if (!nativeBar || disposed || id !== documentID || revision !== chatRevision ||
          !chatLink?.isConnected || chatRoute !== location.hash || chatCovered() ||
          chatTarget(controls()) !== chatLink || window.getSelection()?.isCollapsed === false) return false;
      chatLink.click();
      return true;
    },
    // The native edge gesture reports the finger, the page follows it.
    dragBack(phase, revision, x, speed, id) {
      if (id !== documentID || revision !== chatRevision) return false;
      if (phase === 'begin') return beginReturn();
      if (phase === 'move') {
        if (motion?.kind !== 'pop' || motion.timer) return false;
        place(Math.min(motion.width, Math.max(0, x)));
        return true;
      }
      const commit = phase === 'commit';
      // Without a drag to finish, a recognized swipe is still a request to go back.
      if (motion?.kind !== 'pop') return commit && this.chatBack(revision, id);
      if (!motion.timer) finishReturn(commit && canReturn(), speed);
      return true;
    },
    settings(action, page, id) {
      if (disposed || id !== documentID || !settingsUI || !nativeBar || modal()) return false;
      const { current, title, back, help, view } = settingsUI;
      const fresh = settingsParts();
      const c = controls();
      if (current.settingsPage !== page || c?.state.mode !== 'settings' || c.state.scope !== 'personal' ||
          !fresh || ['route','root','heading','links','back','help'].some(key => fresh[key] !== view[key]) ||
          !fresh.root.hasAttribute('data-cv-native') || photo) return false;
      const target = action === 'back' ? back : action === 'help' ? help : action === 'directory' ? title : null;
      if (!target?.isConnected || target.disabled) return false;
      target.click();
      return true;
    },
    finishAvatar(ticket, jpeg, id) {
      if (disposed || id !== documentID || !photo || ticket !== photo.ticket) return false;
      const input = photo.input;
      photo = null;
      schedule();
      if (!jpeg) return true;
      const c = controls();
      if (jpeg.length > 1500000 || !input.isConnected || input !== avatarInput() ||
          c?.state.mode !== 'settings' || c.state.scope !== 'personal') return false;
      // Only the confirmed square thumbnail is handed to the existing
      // account form. Its React change handler owns the upload and errors.
      const bytes = Uint8Array.from(atob(jpeg), ch => ch.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], 'avatar.jpg', {type:'image/jpeg'}));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', {bubbles:true}));
      return true;
    },
    perform(action, scope, id) {
      if (disposed || id !== documentID) return false;
      const c = controls();
      if (!c || c.state.scope !== scope) return false;
      if (c.state.mode === 'search') {
        if (action === 'search') {
          part(c.layout, 'search')?.scrollTo({top:0});
          return true;
        }
        if (!['chats','tasks','home'].includes(action)) return false;
        if (action !== 'home' && c[action].getAttribute('aria-pressed') !== 'true') c[action].click();
        c.back.click();
        schedule();
        return true;
      }
      if (!['chats','tasks'].includes(c.state.mode)) return false;
      if (action === 'library' || action === 'help') {
        if (scope === 'shared-pending') return false;
        if (c.state.mode === 'chats') savePosition(c.sidebar, scope);
        // Help restores the last focused web control. Don't reopen an old
        // search field and keyboard underneath the returning native profile.
        if (action === 'help') c.space.focus({preventScroll: true});
        profileHome = c.search.hash.slice(0, -'search'.length);
        location.hash = profileHome + action;
        return true;
      }
      if (action === 'archive' || action === 'logout') {
        if (action === 'archive' ? !c.state.canArchive : !c.state.canLogout) return false;
        c[action].click();
        return true;
      }
      if (action === 'backup' && !c.state.backupDue) return false;
      if (action === 'steward' && !c.state.stewardNeeds && !c.state.stewardPending) return false;
      if (personalSettings.has(action) || ['directory','appearance','members'].includes(action)) {
        if (scope === 'shared-pending' || (personalSettings.has(action) && scope !== 'personal') ||
            (action === 'members' && scope === 'personal')) return false;
        if (c.state.mode === 'chats') savePosition(c.sidebar, scope);
        const tab = action === 'directory' ? (scope === 'personal' ? 'account' : 'space')
          : personalSettings.get(action) ?? (action === 'members' ? 'space' : 'appearance');
        const destination = c.search.hash.slice(0, -'search'.length) + 'settings/' + tab;
        requestedIndex = action === 'directory' ? destination : '';
        location.hash = destination;
        return true;
      }
      if (action === 'collect' || action === 'notices') return c.state.scope === 'personal';
      if (action === 'create' && !c.state.canCreate) return false;
      if (action === 'search' && scope === 'shared-pending') return false;
      if (!['chats','tasks','space','search','create','clip'].includes(action)) return false;
      if (action === 'clip' && !c.state.canClip) return false;
      if (!c[action] || c[action].disabled) return false;
      openingSearch = action === 'search';
      const archived = listFor(c.sidebar, 'chats')?.dataset.listState === 'archive';
      if (c.state.mode === 'chats' && ['tasks','search','create'].includes(action)) {
        savePosition(c.sidebar, scope);
      }
      if (action === c.state.mode && !archived) {
        listFor(c.sidebar, action)?.scrollTo({top:0, behavior:'auto'});
      } else c[action].click();
      schedule();
      return true;
    },
    insets(height, transfer, id) {
      if (id !== documentID) return;
      html.style.setProperty('--cv-dock-space', Math.ceil(height) + 'px');
      html.style.setProperty('--cv-transfer-space', transfer ? '50px' : '0px');
    },
    dispose() {
      endMotion();
      disposed = true;
      window.removeEventListener('click', returnTap, true);
      motionEvents.forEach(event => window.removeEventListener(event, interruptMotion, true));
      updateThread('');
      identity = null;
      cancelFold?.();
      clearQuoteFeedback();
      cancelTouch();
      for (const [type, handler] of Object.entries(phoneEvents)) window.removeEventListener(type, handler, true);
      photo = null;
      observer.disconnect();
      settingsUI?.dispose();
      if (frame) cancelAnimationFrame(frame);
      events.forEach(event => window.removeEventListener(event, schedule));
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('input', clearPosition, true);
      window.removeEventListener('click', followLink, true);
      window.removeEventListener('click', tapBubble, true);
      selectable?.removeAttribute('data-cv-select');
      clearPopup();
      media.removeEventListener('change', schedule);
      appearance.removeEventListener('change', schedule);
      html.removeAttribute('data-cv-iphone');
      html.removeAttribute('data-cv-chat');
      html.removeAttribute('data-cv-ui');
      html.style.removeProperty('--cv-dock-space');
      html.style.removeProperty('--cv-transfer-space');
      style.remove();
    }
  };
  sync();
})();
