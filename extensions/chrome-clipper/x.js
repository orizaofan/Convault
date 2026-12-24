// Content script in Chrome's isolated world. No post is sent until the popup confirms.
(() => {
  const ARTICLE = 'article[data-testid="tweet"]';
  const NAME = '[data-testid="User-Name"], [data-testid="UserName"]';
  const TEXT = '[data-testid="tweetText"]';
  const MORE = '[data-testid="tweet-text-show-more-link"]';
  const BUTTON = "convault-x-clip";
  let pending;

  function statusLink(href) {
    if (!href) return null;
    const url = new URL(href, location.href);
    if (!/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/i.test(url.hostname)) return null;
    const m = url.pathname.match(/^\/([a-z0-9_]{1,15}|i\/web)\/status\/(\d+)(?:\/|$)/i);
    return m && { handle: m[1], id: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` };
  }

  // Quotes on X may be a nested article or a link-like card with its own author.
  function quoteOf(root) {
    return [...root.querySelectorAll('article, [role="link"], [data-testid="quoteTweet"]')]
      .find(el => el.matches('article, [data-testid="quoteTweet"]') ||
        el.querySelector(NAME) || (el.querySelector(TEXT) && el.querySelector("time")));
  }

  function identify(root) {
    const quote = quoteOf(root);
    const all = selector => [...root.querySelectorAll(selector)].filter(el => !quote?.contains(el));
    const time = all("time")[0];
    const link = statusLink(time?.closest("a")?.href) || statusLink(root.href) ||
      all('a[href*="/status/"]').filter(a => !a.closest(TEXT))
        .map(a => statusLink(a.href)).find(Boolean);
    return { all, time, link, quote };
  }

  // Keep only enough information for the transfer tab to match a public video.
  function videoFiles(all) {
    const players = all("video, [data-testid='videoPlayer']").filter((el) =>
      el.tagName === "VIDEO" || !el.querySelector("video"));
    const files = players.map((player) => {
      if (player.controlsList?.contains("nodownload")) return { src: "" };
      const links = [player.currentSrc, player.src,
        ...[...player.querySelectorAll("source")].map((node) => node.src)].filter(Boolean);
      const src = links.find((src) => /^https:\/\/video\.twimg\.com\/[^?#]+\.mp4(?:\?|$)/i.test(src)) || "";
      const lookup = !src && links.every(url => /^(?:blob:https:\/\/(?:(?:www|mobile)\.)?(?:twitter|x)\.com\/|https:\/\/video\.twimg\.com\/)/i.test(url));
      const thumb = player.poster?.match(/^https:\/\/pbs\.twimg\.com\/\w+_thumb\/(\d+)\//)?.[1];
      return { src, lookup, thumb, playerCount: players.length };
    });
    for (const a of all("a[download][href]")) {
      if (!/^https:\/\/video\.twimg\.com\/[^?#]+\.mp4(?:\?|$)/i.test(a.href) || files.some(f => f.src === a.href)) continue;
      const slot = files.findIndex(f => f.lookup);
      if (slot >= 0) files[slot] = { src: a.href };
      else if (!players.length) files.push({ src: a.href });
    }
    return files;
  }

  function part({ all, time, link }) {
    const name = all(NAME)[0];
    const handle = (link && link.handle !== "i/web" ? link.handle :
      name?.innerText.match(/@([a-z0-9_]{1,15})\b/i)?.[1]) || "";
    const display = name?.querySelector('a[href^="/"]') || name?.querySelector("span");
    const label = (display?.innerText || "").trim().split("\n")[0];
    const author = [label !== "@" + handle ? label : "", handle ? "@" + handle : ""]
      .filter(Boolean).join(" ").slice(0, 120);
    const date = time?.getAttribute("datetime") || "";
    const text = all(TEXT)[0]?.cloneNode(true);
    text?.querySelectorAll(MORE).forEach(el => el.remove());
    text?.querySelectorAll("br").forEach(el => el.replaceWith("\n"));
    text?.querySelectorAll("img[alt]").forEach(el => el.replaceWith(el.alt));
    const plain = text?.textContent.trim() || "";
    text?.querySelectorAll("a[href]").forEach(a => {
      if (/^https?:$/.test(a.protocol) && !a.textContent.startsWith("@") && !a.textContent.startsWith("#")) {
        a.replaceWith(`[${a.textContent}](${a.href})`);
      }
    });
    const body = text?.textContent.trim() || "";
    const images = [];
    for (const img of all('[data-testid="tweetPhoto"] img, img[src^="https://pbs.twimg.com/media/"]')) {
      const src = img.currentSrc || img.src;
      if (!/^https:\/\/pbs\.twimg\.com\/media\//i.test(src)) continue;
      const url = new URL(src);
      url.searchParams.set("name", "orig");
      if (!images.some(i => i.url === url.href)) {
        images.push({ url: url.href, fallback: src, alt: img.alt || "配图" });
      }
    }
    const truncated = all(MORE).length > 0;
    const files = videoFiles(all);
    const video = files.length > 0;
    const videos = files.map((file, index) => ({
      ...file, index, date, handle, url: link?.url, id: link?.id,
    }));
    const markdown = [
      [author, date, link && `[原帖](${link.url})`].filter(Boolean).join(" · "),
      body, truncated && "（正文未展开，仅保存当前可见部分）",
      ...images.map(i => `![${i.alt.replace(/[\[\]\n]/g, " ")}](${i.url})`),
      video && "（视频请在原帖中查看）",
    ].filter(Boolean).join("\n\n");
    return { link, handle, author, plain, date, images, markdown, truncated, video, videos };
  }

  function post(root) {
    const info = identify(root);
    if (!info.link) return null;
    const main = part(info);
    const quote = info.quote;
    main.preview = main.plain || (quote ? "引用帖" : main.images.length ? "图片帖" : main.video ? "视频帖" : "未识别到正文");
    main.unreadable = !main.plain && !quote && !main.images.length && !main.video;
    if (main.truncated) main.truncatedUrl = main.link.url;
    if (quote) {
      const quoted = part(identify(quote));
      main.markdown += "\n\n> 引用帖\n>\n" + quoted.markdown.replace(/^/gm, "> ");
      main.preview += "\n↳ " + [quoted.author, quoted.plain].filter(Boolean).join(" · ");
      main.images.push(...quoted.images);
      main.videos.push(...quoted.videos.map((v) => ({ ...v, quote: true })));
      if (quoted.truncated) main.truncatedUrl ||= quoted.link?.url || main.link.url;
    }
    return main;
  }

  function articles() {
    return [...document.querySelectorAll(ARTICLE)].filter(a => !a.parentElement.closest(ARTICLE));
  }

  // Called by extract.js in this tab. Bind the click to the original ID even when
  // the timeline recycles a DOM node or navigates before the popup opens.
  globalThis.readConvaultXPost = () => {
    const clicked = pending;
    pending = null;
    const sel = getSelection();
    const selection = clicked ? "" : sel?.toString().trim() || "";
    const detail = statusLink(location.href);
    const cards = articles();
    const selected = selection && sel.rangeCount ? sel.getRangeAt(0).commonAncestorContainer : null;
    const target = clicked ? clicked.link : detail;
    const root = selected ? cards.find(a => a.contains(selected)) :
      target && cards.find(a => identify(a).link?.id === target.id);
    const current = root && post(root);
    if (!current) {
      const url = target?.url || location.href;
      return {
        x: true, url, siteName: "X", title: target ? url : document.title,
        selection: "", markdown: "", images: [],
        warning: selected ? "请只选中一条帖子内的文字。" :
          target ? "未找到对应帖子，请打开原帖或等加载完成后重试。" : "请点击帖子下方的剪藏按钮，或先打开单条帖子。",
      };
    }
    const posts = [current];
    if (current.handle && current.link.id === detail?.id && !selection) {
      const column = root.closest('[data-testid="primaryColumn"], main');
      const list = column ? cards.filter(a => column.contains(a)) : cards;
      const index = list.indexOf(root);
      const ids = new Set([current.link.id]);
      for (const step of [-1, 1]) {
        for (let i = index + step; list[i]; i += step) {
          const next = post(list[i]);
          if (!next || next.handle.toLowerCase() !== current.handle.toLowerCase() ||
              ids.has(next.link.id) || next.unreadable) break;
          ids.add(next.link.id);
          if (step < 0) posts.unshift(next);
          else posts.push(next);
        }
      }
    }
    return {
      x: true, url: current.link.url, siteName: "X", author: current.author, selection,
      title: `${current.author || "X"} · ${(selection || current.plain || current.preview).replace(/\s+/g, " ").slice(0, 80)}`,
      posts, markdown: current.markdown, images: current.images,
      warning: current.unreadable ? "未识别到正文，请打开原帖确认。" : "",
    };
  };

  function tip(text) {
    document.querySelector(".convault-x-tip")?.remove();
    const el = document.createElement("div");
    el.className = "convault-x-tip";
    el.setAttribute("role", "status");
    el.textContent = text;
    document.body.append(el);
    setTimeout(() => el.remove(), 4500);
  }

  function addButton(card) {
    const group = [...card.querySelectorAll('[role="group"]')].find(g =>
      g.closest(ARTICLE) === card && g.querySelector('[data-testid="reply"], [data-testid="like"], [data-testid="unlike"]'));
    if (!group || group.querySelector("." + BUTTON)) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = BUTTON;
    button.title = "剪藏这条帖子到 Convault";
    button.setAttribute("aria-label", button.title);
    button.innerHTML = '<svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16l-7-4zM9 9h6m-3-3v6"/></svg>';
    button.addEventListener("click", async event => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.isTrusted) return;
      const { link } = identify(card);
      if (!link) return tip("暂时无法识别原帖，请打开帖子详情后重试");
      const request = pending = { link };
      setTimeout(() => { if (pending === request) pending = null; }, 30000);
      try {
        if (await chrome.runtime.sendMessage({ type: "open-x-clip" })) return;
        tip("已选中帖子，请在 30 秒内点击工具栏的 Convault 图标");
      } catch {
        tip("请刷新页面后重试");
      }
    });
    group.append(button);
  }

  const dirty = new Set();
  let scheduled = false;
  new MutationObserver(records => {
    for (const { addedNodes, target } of records) {
      const card = target.closest?.(ARTICLE);
      if (card) dirty.add(card);
      for (const node of addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.matches(ARTICLE)) dirty.add(node);
        node.querySelectorAll(ARTICLE).forEach(a => dirty.add(a));
      }
    }
    if (!scheduled && dirty.size) {
      scheduled = true;
      requestAnimationFrame(() => {
        for (const a of dirty) {
          if (a.isConnected && !a.parentElement.closest(ARTICLE)) addButton(a);
        }
        dirty.clear();
        scheduled = false;
      });
    }
  }).observe(document.body, { childList: true, subtree: true });
  articles().forEach(addButton);
})();
