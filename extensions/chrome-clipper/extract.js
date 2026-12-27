// Executed inside the active browser tab so authenticated / JS-rendered pages
// (WeChat MP, Zhihu, Feishu Docs, GitHub private repos, internal wikis) extract cleanly.
(() => {
  // X timelines can contain many unrelated articles. Never score them as one page.
  if (/^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\//i.test(location.href)) {
    if (!globalThis.readConvaultXPost) throw new Error("请刷新 X 页面以启用帖子剪藏");
    return globalThis.readConvaultXPost();
  }

  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "SVG", "CANVAS",
    "NAV", "FOOTER", "ASIDE", "FORM", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "DIALOG",
  ]);
  const BLOCK_TAGS = new Set([
    "P", "DIV", "SECTION", "ARTICLE", "MAIN", "BLOCKQUOTE", "PRE",
    "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "HR",
    "TABLE", "THEAD", "TBODY", "TFOOT", "TR", "FIGURE", "FIGCAPTION", "DL", "DT", "DD",
  ]);
  const NOISE_RE = /(?:^|[\s_-])(nav|navbar|sidebar|footer|header|menu|breadcrumb|comment|comments|share|social|advert|ad-slot|banner|cookie|popup|modal|related|recommend|toc-sidebar)(?:$|[\s_-])/i;
  const MAX_IMAGES = 200; // Counted for the reader. The popup says how many of them get uploaded.

  function meta(name) {
    const el = document.querySelector(`meta[property="${name}"], meta[name="${name}"]`);
    return el ? (el.getAttribute("content") || "").trim() : "";
  }

  function cleanText(s) {
    return (s || "").replace(/\s+/g, " ").trim();
  }

  function resolveImg(el) {
    for (const attr of ["data-src", "data-original", "data-lazy-src", "data-actualsrc", "src"]) {
      const raw = (el.getAttribute(attr) || "").trim();
      if (!raw || raw.startsWith("data:") || raw.startsWith("javascript:")) continue;
      try {
        const u = new URL(raw, location.href);
        if (u.protocol === "http:" || u.protocol === "https:") return u.href;
      } catch {}
    }
    return null;
  }

  function isTiny(el) {
    const w = Number(el.getAttribute("width")) || el.naturalWidth || 0;
    const h = Number(el.getAttribute("height")) || el.naturalHeight || 0;
    return (w > 0 && w <= 24) || (h > 0 && h <= 24);
  }

  function scoreEl(el) {
    const sig = `${el.id || ""} ${typeof el.className === "string" ? el.className : ""}`;
    if (NOISE_RE.test(sig)) return -100;
    const paras = el.querySelectorAll("p, pre, blockquote, li");
    let textLen = 0;
    paras.forEach((p) => { textLen += cleanText(p.innerText || p.textContent).length; });
    if (textLen < 80) textLen = cleanText(el.innerText || el.textContent).length;
    if (!textLen) return 0;
    let linkLen = 0;
    el.querySelectorAll("a").forEach((a) => { linkLen += cleanText(a.textContent).length; });
    const ld = Math.min(0.85, linkLen / textLen);
    const bonus = (el.tagName === "ARTICLE" || el.tagName === "MAIN" || el.getAttribute("role") === "main") ? 1.4 : 1.0;
    return textLen * (1 - ld) * bonus;
  }

  function pickMain() {
    // Known high-signal containers (WeChat MP, Zhihu, Markdown bodies)
    for (const sel of ["#js_content", ".Post-RichText", ".markdown-body", "article", "main", '[role="main"]']) {
      const nodes = [...document.querySelectorAll(sel)].filter((n) => cleanText(n.innerText || n.textContent).length >= 120);
      if (nodes.length) return nodes.sort((a, b) => scoreEl(b) - scoreEl(a))[0];
    }
    const divs = [...document.querySelectorAll("body div, body section")].filter((n) => cleanText(n.innerText || n.textContent).length >= 180);
    if (divs.length) {
      const best = divs.sort((a, b) => scoreEl(b) - scoreEl(a))[0];
      if (scoreEl(best) >= 120) return best;
    }
    return document.body;
  }

  function toMarkdown(node, images, seenImgs, opts = { inPre: false, depth: 0 }) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) {
      return opts.inPre ? (node.nodeValue || "") : (node.nodeValue || "").replace(/\s+/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName;
    if (SKIP_TAGS.has(tag)) return "";
    if (node.hidden || node.getAttribute("aria-hidden") === "true") return "";
    const style = node.style;
    if (style && (style.display === "none" || style.visibility === "hidden")) return "";

    if ((tag === "DIV" || tag === "SECTION") && NOISE_RE.test(`${node.id || ""} ${typeof node.className === "string" ? node.className : ""}`)) {
      if (cleanText(node.textContent).length < 300) return "";
    }

    if (tag === "BR") return "\n";
    if (tag === "HR") return "\n\n---\n\n";
    if (tag === "IMG") {
      if (isTiny(node)) return "";
      const src = resolveImg(node);
      if (!src) return "";
      const alt = cleanText(node.getAttribute("alt")).slice(0, 140);
      if (!seenImgs.has(src) && images.length < MAX_IMAGES) {
        seenImgs.add(src);
        images.push({ url: src, alt });
      }
      return `\n\n![${alt}](${src})\n\n`;
    }
    if (tag === "PRE") {
      const code = node.querySelector("code");
      const cls = code ? (code.className || "") : (node.className || "");
      const m = cls.match(/(?:language|lang)-([a-zA-Z0-9_+-]+)/);
      const lang = m ? m[1] : "";
      const txt = (node.innerText || node.textContent || "").replace(/^\n+|\n+$/g, "");
      return txt ? `\n\n\`\`\`${lang}\n${txt}\n\`\`\`\n\n` : "";
    }
    if (tag === "CODE" && !opts.inPre) {
      const txt = (node.textContent || "").trim();
      return txt ? `\`${txt}\`` : "";
    }
    if (tag === "A") {
      const inner = [...node.childNodes].map((c) => toMarkdown(c, images, seenImgs, opts)).join("").trim();
      if (!inner) return "";
      const href = (node.getAttribute("href") || "").trim();
      if (href && !href.startsWith("#") && !href.startsWith("javascript:") && !href.startsWith("mailto:")) {
        try {
          const u = new URL(href, location.href);
          if (u.protocol === "http:" || u.protocol === "https:") return `[${inner}](${u.href})`;
        } catch {}
      }
      return inner;
    }
    if (tag === "STRONG" || tag === "B") {
      const inner = [...node.childNodes].map((c) => toMarkdown(c, images, seenImgs, opts)).join("").trim();
      return inner ? `**${inner}**` : "";
    }
    if (tag === "EM" || tag === "I") {
      const inner = [...node.childNodes].map((c) => toMarkdown(c, images, seenImgs, opts)).join("").trim();
      return inner ? `*${inner}*` : "";
    }
    if (/^H[1-6]$/.test(tag)) {
      const lvl = Number(tag[1]);
      const inner = cleanText([...node.childNodes].map((c) => toMarkdown(c, images, seenImgs, opts)).join(""));
      return inner ? `\n\n${"#".repeat(lvl)} ${inner}\n\n` : "";
    }
    if (tag === "BLOCKQUOTE") {
      const inner = [...node.childNodes].map((c) => toMarkdown(c, images, seenImgs, opts)).join("").trim();
      if (!inner) return "";
      return "\n\n" + inner.split("\n").map((l) => (l.trim() ? `> ${l}` : ">")).join("\n") + "\n\n";
    }
    if (tag === "UL" || tag === "OL") {
      const indent = "  ".repeat(opts.depth);
      const out = [];
      let idx = 1;
      for (const ch of node.children) {
        if (ch.tagName === "LI") {
          let body = [...ch.childNodes].map((c) => toMarkdown(c, images, seenImgs, { ...opts, depth: opts.depth + 1 })).join("").trim();
          body = body.replace(/\n{2,}/g, `\n${indent}  `);
          if (body) {
            out.push(`${indent}${tag === "OL" ? `${idx}. ` : "- "}${body}`);
            idx += 1;
          }
        }
      }
      return out.length ? `\n\n${out.join("\n")}\n\n` : "";
    }
    if (tag === "TABLE") {
      const trs = node.querySelectorAll("tr");
      const grid = [];
      for (const tr of trs) {
        const cells = [...tr.children].filter((c) => c.tagName === "TH" || c.tagName === "TD");
        if (cells.length) grid.push(cells.map((c) => cleanText(c.textContent).replace(/\|/g, "\\|")));
      }
      if (!grid.length) return "";
      const cols = grid.reduce((max, r) => Math.max(max, r.length), 0);
      if (cols * grid.length > 100000) return "\n\n" + grid.map(r => r.join(" | ")).join("\n") + "\n\n";
      const pad = grid.map((r) => [...r, ...Array(cols - r.length).fill("")]);
      const lines = [
        `| ${pad[0].join(" | ")} |`,
        `| ${Array(cols).fill("---").join(" | ")} |`,
        ...pad.slice(1).map((r) => `| ${r.join(" | ")} |`),
      ];
      return `\n\n${lines.join("\n")}\n\n`;
    }

    const inner = [...node.childNodes].map((c) => toMarkdown(c, images, seenImgs, opts)).join("");
    if (BLOCK_TAGS.has(tag)) {
      const trimmed = inner.trim();
      return trimmed ? `\n\n${trimmed}\n\n` : "";
    }
    return inner;
  }

  const images = [];
  const seenImgs = new Set();
  const main = pickMain();
  let markdown = toMarkdown(main, images, seenImgs)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const sel = window.getSelection ? window.getSelection() : null;
  let selection = "";
  const selectionImages = [];
  if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
    const wrap = document.createElement("div");
    wrap.appendChild(sel.getRangeAt(0).cloneContents());
    selection = toMarkdown(wrap, selectionImages, new Set())
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim() || sel.toString().trim();
  }

  const title = cleanText(meta("og:title") || meta("twitter:title") || document.title).slice(0, 300) || location.hostname;
  const siteName = cleanText(meta("og:site_name") || location.hostname).slice(0, 120);
  const author = cleanText(meta("author") || meta("article:author")).slice(0, 120) || null;

  return {
    url: location.href,
    title,
    siteName,
    author,
    selection,
    selectionImages,
    markdown,
    images,
  };
})();
