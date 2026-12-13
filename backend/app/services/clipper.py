"""Web Clipper service: SSRF-hardened URL fetching, article extraction to Markdown, and image archiving.

Two ingestion modes share the same storage & provenance model:
  1. Server URL mode (`preview_url` / `clip_url`): validates the URL and every redirect hop against
     private/loopback/link-local/NAT64 IPs (DNS-pinned HTTP/HTTPS connections, zero DNS rebinding),
     extracts the primary article into clean Markdown, and optionally downloads referenced images
     into BlobStore as native attachments so link-rot and hotlink blocks cannot break archives.
  2. Client content mode (`clip_content`): accepts pre-extracted Markdown / selection + optional
     pre-uploaded attachment_ids from the Chrome/Edge extension (supports authenticated/paywalled
     pages directly inside the user's browser tab).
"""

from __future__ import annotations

import hashlib
import http.client
import mimetypes
import re
import socket
import ssl
import urllib.parse
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import Settings
from ..security.auth import Principal
from ..storage.blobs import BlobStore
from . import attachments as att_svc
from . import content_index as idx_svc
from . import conversations as conv_svc
from .conversations import Invalid, Provenance, iso
from .webhooks import _resolve_host_ips


MAX_HTML_BYTES = 5 * 1024 * 1024  # 5 MiB HTML limit
MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MiB per embedded image
MAX_IMAGES_PER_CLIP = 20
DEFAULT_MAX_IMAGES = 12
MAX_REDIRECTS = 5
FETCH_TIMEOUT_SECONDS = 15
IMAGE_TIMEOUT_SECONDS = 12
INLINE_MARKDOWN_LIMIT = 24_000  # longer articles attach full .md file + crisp excerpt in message
USER_AGENT = "Mozilla/5.0 (compatible; ConvaultClipper/1.0; +https://convault.local)"

_SKIP_TAGS = frozenset({
    "script", "style", "noscript", "template", "iframe", "svg", "canvas",
    "nav", "footer", "aside", "form", "button", "input", "select", "textarea", "dialog",
})
_BLOCK_TAGS = frozenset({
    "p", "div", "section", "article", "main", "blockquote", "pre",
    "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "hr",
    "table", "thead", "tbody", "tfoot", "tr", "figure", "figcaption", "dl", "dt", "dd",
})
_NOISE_ID_CLASS_RE = re.compile(
    r"(?:^|[\s_-])(nav|navbar|sidebar|footer|header|menu|breadcrumb|comment|comments|share|social|advert|ad-slot|banner|cookie|popup|modal|related|recommend|toc-sidebar)(?:$|[\s_-])",
    re.I,
)
_CHARSET_META_RE = re.compile(rb'charset=["\']?\s*([a-zA-Z0-9._-]+)', re.I)


# ------------------------------------------------------------------ SSRF-hardened DNS-pinned fetch


def validate_clip_url(url: str, *, allow_private: bool = False) -> tuple[str, urllib.parse.ParseResult, str, int, list[tuple[int, str]]]:
    clean = (url or "").strip()
    if not clean or len(clean) > 2048:
        raise Invalid("网页链接格式不正确（长度需在 1–2048 字符内）")
    parsed = urllib.parse.urlparse(clean)
    if parsed.scheme not in ("http", "https"):
        raise Invalid("仅支持 http:// 或 https:// 网页链接")
    if parsed.username or parsed.password:
        raise Invalid("链接不能包含用户名或密码")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise Invalid("链接缺少有效域名")
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        raise Invalid("链接端口无效") from None
    if not 1 <= port <= 65535:
        raise Invalid("链接端口无效")
    if not allow_private:
        if host in ("localhost", "localhost.localdomain") or host.endswith(".local") or host.endswith(".internal"):
            raise Invalid("不允许剪藏本机或内网地址")
    targets = _resolve_host_ips(host, port, allow_private=allow_private)
    return clean, parsed, host, port, targets


def validate_external_url_syntax(url: str) -> str:
    """Syntax-only check for client-submitted source URLs (no DNS/network access)."""
    clean = (url or "").strip()
    if not clean or len(clean) > 2048:
        raise Invalid("来源链接格式不正确")
    parsed = urllib.parse.urlparse(clean)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise Invalid("来源链接必须是有效的 http:// 或 https:// 地址")
    if parsed.username or parsed.password:
        raise Invalid("来源链接不能包含用户名或密码")
    return clean


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, connect_ip: str, sni_host: str, port: int, timeout: float, context: ssl.SSLContext):
        super().__init__(sni_host, port=port, timeout=timeout, context=context)
        self._connect_ip = connect_ip
        self._sni_host = sni_host

    def connect(self) -> None:
        raw = socket.create_connection((self._connect_ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(raw, server_hostname=self._sni_host)


class _PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, connect_ip: str, host_header: str, port: int, timeout: float):
        super().__init__(host_header, port=port, timeout=timeout)
        self._connect_ip = connect_ip

    def connect(self) -> None:
        self.sock = socket.create_connection((self._connect_ip, self.port), self.timeout)


def _fetch_bytes(
    url: str,
    *,
    max_bytes: int,
    timeout: float,
    accept: str,
    referer: str | None = None,
    allow_private: bool = False,
) -> tuple[str, int, str, bytes]:
    """Fetch a public HTTP(S) resource with DNS pinning, hop-by-hop SSRF validation, and byte cap."""
    current = url
    ssl_ctx = ssl.create_default_context()
    for _ in range(MAX_REDIRECTS + 1):
        clean, parsed, host, port, targets = validate_clip_url(current, allow_private=allow_private)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        host_hdr = host if ((parsed.scheme == "https" and port == 443) or (parsed.scheme == "http" and port == 80)) else f"{host}:{port}"
        headers = {
            "Host": host_hdr,
            "User-Agent": USER_AGENT,
            "Accept": accept,
            "Accept-Encoding": "identity",
            "Connection": "close",
        }
        if referer:
            headers["Referer"] = referer

        last_err: Exception | None = None
        resp_status = 0
        resp_headers: dict[str, str] = {}
        body = b""
        connected = False

        for _fam, ip in targets:
            conn: http.client.HTTPConnection | None = None
            try:
                if parsed.scheme == "https":
                    conn = _PinnedHTTPSConnection(ip, host, port, timeout, ssl_ctx)
                else:
                    conn = _PinnedHTTPConnection(ip, host, port, timeout)
                conn.request("GET", path, headers=headers)
                resp = conn.getresponse()
                resp_status = resp.status
                resp_headers = {k.lower(): v for k, v in resp.getheaders()}
                if resp_status in (301, 302, 303, 307, 308):
                    resp.read(1024)
                    connected = True
                    break
                clen = resp_headers.get("content-length")
                if clen and clen.isdigit() and int(clen) > max_bytes:
                    raise Invalid(f"远程资源超过大小上限（{max_bytes // (1024 * 1024)} MB）")
                chunks: list[bytes] = []
                total = 0
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise Invalid(f"远程资源超过大小上限（{max_bytes // (1024 * 1024)} MB）")
                    chunks.append(chunk)
                body = b"".join(chunks)
                connected = True
                break
            except Invalid:
                raise
            except Exception as e:  # noqa: BLE001
                last_err = e
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:  # noqa: BLE001
                        pass

        if not connected:
            raise Invalid(f"无法访问目标网页：{last_err}")

        if resp_status in (301, 302, 303, 307, 308):
            loc = resp_headers.get("location")
            if not loc:
                raise Invalid(f"目标网页返回重定向（HTTP {resp_status}）但缺少 Location")
            current = urllib.parse.urljoin(clean, loc.strip())
            continue

        ctype = resp_headers.get("content-type", "")
        return clean, resp_status, ctype, body

    raise Invalid("网页重定向次数过多")


def _decode_html(raw: bytes, content_type: str) -> str:
    m = re.search(r"charset=([^\s;\"']+)", content_type or "", re.I)
    candidates: list[str] = []
    if m:
        candidates.append(m.group(1).strip())
    meta_m = _CHARSET_META_RE.search(raw[:4096])
    if meta_m:
        candidates.append(meta_m.group(1).decode("ascii", errors="ignore").strip())
    candidates.extend(["utf-8", "gb18030", "latin-1"])
    for enc in candidates:
        if not enc:
            continue
        try:
            return raw.decode(enc)
        except (LookupError, UnicodeDecodeError):
            continue
    return raw.decode("utf-8", errors="replace")


# ------------------------------------------------------------------ HTML -> Markdown extractor


@dataclass
class _Node:
    tag: str
    attrs: dict[str, str] = field(default_factory=dict)
    children: list[_Node | str] = field(default_factory=list)


class _MiniDOMParser(HTMLParser):
    _VOID = frozenset({"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"})

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root = _Node("document")
        self.stack: list[_Node] = [self.root]
        self.meta: dict[str, str] = {}
        self.title_parts: list[str] = []
        self._in_title = False
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        amap = {k.lower(): (v or "") for k, v in attrs}
        if t == "meta":
            key = (amap.get("property") or amap.get("name") or "").strip().lower()
            val = amap.get("content", "").strip()
            if key and val and key not in self.meta:
                self.meta[key] = val
            return
        if t == "title":
            self._in_title = True
            return
        if self._skip_depth > 0:
            if t not in self._VOID:
                self._skip_depth += 1
            return
        if t in _SKIP_TAGS:
            if t not in self._VOID:
                self._skip_depth = 1
            return
        node = _Node(t, amap)
        self.stack[-1].children.append(node)
        if t not in self._VOID:
            self.stack.append(node)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "title":
            self._in_title = False
            return
        if self._skip_depth > 0:
            self._skip_depth -= 1
            return
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == t:
                del self.stack[i:]
                break

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title_parts.append(data)
            return
        if self._skip_depth > 0:
            return
        if data:
            self.stack[-1].children.append(data)


def _plain_text(node: _Node | str) -> str:
    if isinstance(node, str):
        return node
    return "".join(_plain_text(c) for c in node.children)


def _find_all(node: _Node, tags: set[str]) -> list[_Node]:
    out: list[_Node] = []
    for c in node.children:
        if isinstance(c, _Node):
            if c.tag in tags:
                out.append(c)
            out.extend(_find_all(c, tags))
    return out


def _link_density(node: _Node) -> float:
    total = len(" ".join(_plain_text(node).split()))
    if total == 0:
        return 1.0
    link_chars = sum(len(" ".join(_plain_text(a).split())) for a in _find_all(node, {"a"}))
    return link_chars / total


def _score_container(node: _Node) -> float:
    cls_id = f"{node.attrs.get('id', '')} {node.attrs.get('class', '')}"
    if _NOISE_ID_CLASS_RE.search(cls_id):
        return -100.0
    paras = _find_all(node, {"p", "pre", "blockquote", "li"})
    text_len = sum(len(" ".join(_plain_text(p).split())) for p in paras)
    if text_len < 80:
        text_len = len(" ".join(_plain_text(node).split()))
    ld = _link_density(node)
    bonus = 1.4 if node.tag in ("article", "main") or node.attrs.get("role") == "main" else 1.0
    return text_len * (1.0 - min(0.85, ld)) * bonus


def _pick_main_node(root: _Node) -> _Node:
    bodies = _find_all(root, {"body"})
    scope = bodies[0] if bodies else root
    articles = [n for n in _find_all(scope, {"article", "main"}) if len(" ".join(_plain_text(n).split())) >= 120]
    if articles:
        return max(articles, key=_score_container)
    # Check role="main" or WeChat / common article containers (#js_content, etc.)
    candidates = [n for n in _find_all(scope, {"div", "section"}) if len(" ".join(_plain_text(n).split())) >= 160]
    if candidates:
        best = max(candidates, key=_score_container)
        if _score_container(best) >= 120:
            return best
    return scope


def _resolve_img_src(attrs: dict[str, str], base_url: str) -> str | None:
    for attr in ("data-src", "data-original", "data-lazy-src", "src"):
        val = (attrs.get(attr) or "").strip()
        if not val or val.startswith("data:") or val.startswith("javascript:"):
            continue
        resolved = urllib.parse.urljoin(base_url, val)
        p = urllib.parse.urlparse(resolved)
        if p.scheme in ("http", "https") and p.hostname:
            return resolved
    return None


def _is_tiny_pixel(attrs: dict[str, str]) -> bool:
    for dim in ("width", "height"):
        raw = (attrs.get(dim) or "").strip().rstrip("px")
        if raw.isdigit() and int(raw) <= 2:
            return True
    return False


def _node_to_markdown(node: _Node | str, base_url: str, images: list[dict[str, str]], seen_imgs: set[str],
                      *, in_pre: bool = False, list_depth: int = 0) -> str:
    if isinstance(node, str):
        return node if in_pre else re.sub(r"\s+", " ", node)

    tag = node.tag
    cls_id = f"{node.attrs.get('id', '')} {node.attrs.get('class', '')}"
    if tag in ("div", "section") and _NOISE_ID_CLASS_RE.search(cls_id) and len(" ".join(_plain_text(node).split())) < 300:
        return ""

    if tag == "br":
        return "\n"
    if tag == "hr":
        return "\n\n---\n\n"
    if tag == "img":
        if _is_tiny_pixel(node.attrs):
            return ""
        src = _resolve_img_src(node.attrs, base_url)
        if not src:
            return ""
        alt = " ".join((node.attrs.get("alt") or "").split())[:160]
        if src not in seen_imgs and len(images) < MAX_IMAGES_PER_CLIP:
            seen_imgs.add(src)
            images.append({"url": src, "alt": alt})
        return f"\n\n![{alt}]({src})\n\n" if alt else f"\n\n![]({src})\n\n"

    if tag == "pre":
        code_nodes = [c for c in node.children if isinstance(c, _Node) and c.tag == "code"]
        lang = ""
        if code_nodes:
            cls = code_nodes[0].attrs.get("class", "")
            lm = re.search(r"(?:language|lang)-([a-zA-Z0-9_+-]+)", cls)
            if lm:
                lang = lm.group(1)
        code_text = _plain_text(node).strip("\n")
        return f"\n\n```{lang}\n{code_text}\n```\n\n" if code_text else ""

    if tag == "code" and not in_pre:
        inner = _plain_text(node).strip()
        return f"`{inner}`" if inner else ""

    if tag == "a":
        inner = "".join(_node_to_markdown(c, base_url, images, seen_imgs, in_pre=in_pre, list_depth=list_depth) for c in node.children).strip()
        href = (node.attrs.get("href") or "").strip()
        if not inner:
            return ""
        if href and not href.startswith(("#", "javascript:", "mailto:")):
            full = urllib.parse.urljoin(base_url, href)
            if urllib.parse.urlparse(full).scheme in ("http", "https"):
                return f"[{inner}]({full})"
        return inner

    if tag in ("strong", "b"):
        inner = "".join(_node_to_markdown(c, base_url, images, seen_imgs, list_depth=list_depth) for c in node.children).strip()
        return f"**{inner}**" if inner else ""

    if tag in ("em", "i"):
        inner = "".join(_node_to_markdown(c, base_url, images, seen_imgs, list_depth=list_depth) for c in node.children).strip()
        return f"*{inner}*" if inner else ""

    if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
        lvl = int(tag[1])
        inner = " ".join("".join(_node_to_markdown(c, base_url, images, seen_imgs) for c in node.children).split())
        return f"\n\n{'#' * lvl} {inner}\n\n" if inner else ""

    if tag == "blockquote":
        inner = "".join(_node_to_markdown(c, base_url, images, seen_imgs, list_depth=list_depth) for c in node.children).strip()
        if not inner:
            return ""
        lines = [f"> {line}" if line.strip() else ">" for line in inner.splitlines()]
        return "\n\n" + "\n".join(lines) + "\n\n"

    if tag in ("ul", "ol"):
        items_md: list[str] = []
        idx = 1
        indent = "  " * list_depth
        for child in node.children:
            if isinstance(child, _Node) and child.tag == "li":
                body = "".join(_node_to_markdown(c, base_url, images, seen_imgs, list_depth=list_depth + 1) for c in child.children).strip()
                body = re.sub(r"\n{2,}", "\n" + indent + "  ", body)
                if body:
                    prefix = f"{idx}. " if tag == "ol" else "- "
                    items_md.append(f"{indent}{prefix}{body}")
                    idx += 1
        return ("\n\n" + "\n".join(items_md) + "\n\n") if items_md else ""

    if tag == "table":
        rows = _find_all(node, {"tr"})
        grid: list[list[str]] = []
        for r in rows:
            cells = [c for c in r.children if isinstance(c, _Node) and c.tag in ("th", "td")]
            if cells:
                grid.append([" ".join(_plain_text(c).split()).replace("|", "\\|") for c in cells])
        if not grid:
            return ""
        cols = max(len(r) for r in grid)
        if cols * len(grid) > 100_000:
            return "\n\n" + "\n".join(" | ".join(row) for row in grid) + "\n\n"
        padded = [r + [""] * (cols - len(r)) for r in grid]
        lines = [
            "| " + " | ".join(padded[0]) + " |",
            "| " + " | ".join(["---"] * cols) + " |",
        ]
        for r in padded[1:]:
            lines.append("| " + " | ".join(r) + " |")
        return "\n\n" + "\n".join(lines) + "\n\n"

    inner = "".join(_node_to_markdown(c, base_url, images, seen_imgs, in_pre=in_pre, list_depth=list_depth) for c in node.children)
    if tag in _BLOCK_TAGS:
        inner = inner.strip()
        return f"\n\n{inner}\n\n" if inner else ""
    return inner


@dataclass
class ExtractedPage:
    url: str
    final_url: str
    domain: str
    title: str
    site_name: str
    author: str | None
    published_at: datetime | None
    excerpt: str
    markdown: str
    images: list[dict[str, str]]


def extract_html(html_text: str, url: str, final_url: str) -> ExtractedPage:
    parser = _MiniDOMParser()
    parser.feed(html_text)
    parser.close()

    domain = (urllib.parse.urlparse(final_url).hostname or "").lower()
    raw_title = (
        parser.meta.get("og:title")
        or parser.meta.get("twitter:title")
        or "".join(parser.title_parts)
        or ""
    )
    title = " ".join(raw_title.split())[:300]
    main_node = _pick_main_node(parser.root)
    if not title:
        h1s = _find_all(main_node, {"h1"})
        title = " ".join(_plain_text(h1s[0]).split())[:300] if h1s else domain or final_url
    site_name = " ".join((parser.meta.get("og:site_name") or domain).split())[:120]
    author = " ".join((parser.meta.get("author") or parser.meta.get("article:author") or "").split())[:120] or None

    published_at: datetime | None = None
    pub_raw = parser.meta.get("article:published_time") or parser.meta.get("date") or parser.meta.get("pubdate")
    if pub_raw:
        try:
            published_at = datetime.fromisoformat(pub_raw.replace("Z", "+00:00"))
        except ValueError:
            published_at = None

    images: list[dict[str, str]] = []
    seen_imgs: set[str] = set()
    md_raw = _node_to_markdown(main_node, final_url, images, seen_imgs)
    md = re.sub(r"[ \t]+\n", "\n", md_raw)
    md = re.sub(r"\n{3,}", "\n\n", md).strip()
    if not md:
        desc = parser.meta.get("og:description") or parser.meta.get("description") or ""
        md = " ".join(desc.split())

    # If article had no inline images, fall back to og:image when present
    if not images and parser.meta.get("og:image"):
        og_img = urllib.parse.urljoin(final_url, parser.meta["og:image"])
        if urllib.parse.urlparse(og_img).scheme in ("http", "https"):
            images.append({"url": og_img, "alt": title})

    plain = re.sub(r"!\[[^\]]*\]\([^)]+\)", "", md)
    plain = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", plain)
    plain = re.sub(r"[#*`>_~|-]+", " ", plain)
    excerpt = " ".join(plain.split())[:260]
    if not excerpt:
        excerpt = " ".join((parser.meta.get("og:description") or parser.meta.get("description") or "").split())[:260]

    return ExtractedPage(
        url=url,
        final_url=final_url,
        domain=domain,
        title=title or domain or "Web Clip",
        site_name=site_name or domain,
        author=author,
        published_at=published_at,
        excerpt=excerpt,
        markdown=md,
        images=images,
    )


def preview_url(url: str, *, allow_private: bool = False) -> dict[str, Any]:
    final_url, status, ctype, raw = _fetch_bytes(
        url,
        max_bytes=MAX_HTML_BYTES,
        timeout=FETCH_TIMEOUT_SECONDS,
        accept="text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
        allow_private=allow_private,
    )
    if status >= 400:
        raise Invalid(f"目标网页返回 HTTP {status}")
    low_ctype = (ctype or "").lower()
    if "text/plain" in low_ctype or "text/markdown" in low_ctype:
        text = _decode_html(raw, ctype).strip()
        domain = (urllib.parse.urlparse(final_url).hostname or "").lower()
        name = urllib.parse.urlparse(final_url).path.rsplit("/", 1)[-1] or domain
        page = ExtractedPage(
            url=url, final_url=final_url, domain=domain, title=name[:300],
            site_name=domain, author=None, published_at=None,
            excerpt=" ".join(text.split())[:260], markdown=text, images=[],
        )
    elif "html" in low_ctype or "xml" in low_ctype or not low_ctype:
        page = extract_html(_decode_html(raw, ctype), url, final_url)
    else:
        raise Invalid(f"暂不支持直接剪藏此内容类型（{ctype.split(';', 1)[0]}），请下载后作为附件上传")

    return {
        "url": page.url,
        "final_url": page.final_url,
        "domain": page.domain,
        "title": page.title,
        "site_name": page.site_name,
        "author": page.author,
        "published_at": iso(page.published_at),
        "excerpt": page.excerpt,
        "markdown_preview": page.markdown[:1200],
        "char_count": len(page.markdown),
        "image_count": len(page.images),
        "images": page.images[:MAX_IMAGES_PER_CLIP],
        "_page": page,  # internal use by clip_url; stripped in HTTP response
    }


def _image_filename(img_url: str, mime: str, index: int) -> str:
    path_name = urllib.parse.urlparse(img_url).path.rsplit("/", 1)[-1]
    clean = re.sub(r"[^A-Za-z0-9._-]+", "_", path_name)[:80]
    ext = mimetypes.guess_extension(mime.split(";", 1)[0].strip().lower()) or ".jpg"
    if ext == ".jpe":
        ext = ".jpg"
    if clean and "." in clean:
        return clean
    digest = hashlib.sha1(img_url.encode("utf-8")).hexdigest()[:8]
    return f"clip_img_{index + 1}_{digest}{ext}"


def _format_clip_message(title: str, url: str, site_name: str, body_md: str, note: str | None) -> str:
    parts: list[str] = []
    if note and note.strip():
        parts.append(note.strip())
    header = f"# {title}\n\n> 来源：[{site_name}]({url})" if title else f"> 来源：[{site_name}]({url})"
    parts.append(header)
    if body_md and body_md.strip():
        parts.append(body_md.strip())
    return "\n\n".join(parts)


def _resolve_target_conversation(
    db: Session,
    principal: Principal,
    *,
    conversation_id: str | None,
    new_conversation_title: str | None,
    fallback_title: str,
    private: bool,
    auto_index: bool,
) -> tuple[str, bool]:
    if conversation_id:
        if not principal.allows(conversation_id):
            raise Invalid("无权访问目标会话")
        c = conv_svc.get_conversation(db, conversation_id)
        return c.id, bool(c.auto_index)

    if principal.kind == "token":
        principal.require("create_conversations")
    title = (new_conversation_title or fallback_title or "网页剪藏").strip()[:300]
    grant_ids = [principal.token_id] if (principal.kind == "token" and principal.token_id) else []
    c = conv_svc.create_conversation(
        db, title, via="web" if principal.kind == "user" else "api",
        private=private, auto_index=auto_index, grant_token_ids=grant_ids,
    )
    return c.id, bool(c.auto_index)


def _save_markdown_attachment(
    db: Session, settings: Settings, store: BlobStore,
    conversation_id: str, title: str, full_md: str, source_url: str,
) -> str:
    safe_name = re.sub(r'[\\/:*?"<>|]+', "_", title).strip()[:100] or "web-clip"
    data = full_md.encode("utf-8")

    def _chunks() -> Iterator[bytes]:
        yield data

    att = att_svc.store_chunks(
        db, settings, store, _chunks(),
        conversation_id=conversation_id,
        original_name=f"{safe_name}.md",
        reported_mime="text/markdown",
        source_kind="web_clip",
        provenance={"source_url": source_url, "kind": "article_markdown"},
    )
    return att.id


PreparedClip = tuple[ExtractedPage, list[tuple[Path, str, str, str]], int]


def prepare_url(url: str, directory: Path, *, max_images: int, allow_private: bool) -> PreparedClip:
    """Finish external I/O before reserving the write or opening its transaction."""
    page = preview_url(url, allow_private=allow_private)["_page"]
    images = []
    failed = 0
    for i, img in enumerate(page.images[:max_images]):
        try:
            final_url, status, ctype, data = _fetch_bytes(
                img["url"], max_bytes=MAX_IMAGE_BYTES, timeout=IMAGE_TIMEOUT_SECONDS,
                accept="image/*,*/*;q=0.5", referer=page.final_url, allow_private=allow_private,
            )
        except (Invalid, OSError, ValueError):
            failed += 1
            continue
        mime = (ctype or "").split(";", 1)[0].strip().lower()
        if status >= 400 or not data or not mime.startswith("image/"):
            failed += 1
            continue
        path = directory / str(i)
        path.write_bytes(data)
        images.append((path, final_url, mime, img.get("alt") or ""))
    return page, images, failed


def clip_url(
    db: Session, settings: Settings, store: BlobStore, principal: Principal, *,
    prepared: PreparedClip, conversation_id: str | None, new_conversation_title: str | None,
    private: bool, auto_index: bool, note: str | None,
) -> dict[str, Any]:
    page, images, images_failed = prepared
    cid, conv_auto_index = _resolve_target_conversation(
        db, principal,
        conversation_id=conversation_id,
        new_conversation_title=new_conversation_title,
        fallback_title=page.title,
        private=private,
        auto_index=auto_index,
    )

    att_ids: list[str] = []
    can_upload = principal.kind == "user" or "upload_attachments" in principal.permissions
    for i, (path, final_url, mime, alt) in enumerate(images):
        with path.open("rb") as src:
            att = att_svc.store_chunks(
                db, settings, store, iter(lambda: src.read(65536), b""),
                conversation_id=cid, original_name=_image_filename(final_url, mime, i),
                reported_mime=mime, source_kind="web_clip",
                provenance={"source_url": page.final_url, "image_url": final_url, "alt": alt},
            )
        att_ids.append(att.id)
    images_saved = len(att_ids)

    full_text = _format_clip_message(page.title, page.final_url, page.site_name, page.markdown, note)
    saved_as_file = False
    if len(full_text) > min(INLINE_MARKDOWN_LIMIT, settings.max_message_chars) and can_upload:
        att_ids.insert(0, _save_markdown_attachment(db, settings, store, cid, page.title, full_text, page.final_url))
        summary_body = page.excerpt + ("\n\n（全文较长，已同时保存为 Markdown 附件）" if page.excerpt else "（全文已保存为 Markdown 附件）")
        msg_text = _format_clip_message(page.title, page.final_url, page.site_name, summary_body, note)
        saved_as_file = True
    else:
        if len(full_text) > settings.max_message_chars:
            raise Invalid("正文超出消息长度限制，未保存。请启用附件上传或缩短正文 / "
                          "Clip too long. Nothing saved. Enable attachment uploads or shorten the text.")
        msg_text = full_text

    sender_meta: dict[str, Any] = {
        "original": {"origin": page.site_name, "url": page.final_url, "author": page.author},
    }
    if principal.kind == "token":
        sender_meta["token_name"] = principal.token_name
        if principal.token_id:
            from ..models import ApiToken
            from . import recorder as rec_svc

            tok = db.get(ApiToken, principal.token_id)
            if tok is not None:
                rec_svc.check_message_rate(db, settings, tok)
    msg, _ = conv_svc.post_message(
        db, cid, msg_text, att_ids,
        provenance=Provenance(
            source_kind="web_clip",
            provider=page.domain,
            sender=sender_meta,
            original_event_at=page.published_at,
            provider_metadata={
                "url": page.final_url,
                "title": page.title,
                "site_name": page.site_name,
                "clipped_via": "server_url",
                "saved_as_file": saved_as_file,
                "images_saved": images_saved,
                "images_failed": images_failed,
            },
        ),
        author_user_id=principal.user_id if (principal.kind == "user" and principal.space_id is not None) else None,
        author_name=principal.username if (principal.kind == "user" and principal.space_id is not None) else None,
        max_chars=settings.max_message_chars,
        max_attachments=max(settings.max_attachments_per_message, len(att_ids)),
    )
    if principal.kind == "token" and principal.token_id:
        msg.created_by_token_id = principal.token_id
    should_index = conv_auto_index if (principal.kind == "token" and conversation_id) else (conv_auto_index or auto_index)
    if should_index and att_ids:
        idx_svc.request_index(db, settings, cid, att_ids)

    return {
        "conversation_id": cid,
        "message_id": msg.id,
        "title": page.title,
        "url": page.final_url,
        "images_saved": images_saved,
        "images_failed": images_failed,
        "saved_as_file": saved_as_file,
        "message": conv_svc.message_dict(msg),
    }


def clip_content(
    db: Session,
    settings: Settings,
    store: BlobStore,
    principal: Principal,
    *,
    url: str,
    title: str,
    markdown: str = "",
    selection: str = "",
    site_name: str | None = None,
    author: str | None = None,
    note: str | None = None,
    conversation_id: str | None = None,
    new_conversation_title: str | None = None,
    private: bool = False,
    auto_index: bool = False,
    attachment_ids: list[str] | None = None,
) -> dict[str, Any]:
    if principal.kind == "token":
        principal.require("append_messages")

    clean_url = validate_external_url_syntax(url)
    domain = (urllib.parse.urlparse(clean_url).hostname or "").lower()
    clean_title = " ".join((title or "").split())[:300] or domain
    clean_site = " ".join((site_name or domain).split())[:120] or domain
    body_md = (selection or markdown or "").strip()

    cid, conv_auto_index = _resolve_target_conversation(
        db, principal,
        conversation_id=conversation_id,
        new_conversation_title=new_conversation_title,
        fallback_title=clean_title,
        private=private,
        auto_index=auto_index,
    )

    att_ids = list(dict.fromkeys(attachment_ids or []))
    can_upload = principal.kind == "user" or "upload_attachments" in principal.permissions
    if att_ids:
        from ..models import Attachment, UploadSession
        from ..security.permissions import PermissionDenied

        if principal.kind == "token":
            if not can_upload:
                raise PermissionDenied("this token does not have the 'upload_attachments' permission")
            for aid in att_ids:
                a = db.get(Attachment, aid)
                if a is None or a.conversation_id != cid or a.status != "staged":
                    raise Invalid(f"attachment {aid} is not a staged upload in this conversation")
                prov = a.provenance or {}
                sess_owner = db.scalar(select(UploadSession.token_id).where(UploadSession.attachment_id == aid))
                if prov.get("uploaded_by_token_id") != principal.token_id and sess_owner != principal.token_id:
                    raise PermissionDenied(f"attachment {aid} was not uploaded by this token")
        else:
            for aid in att_ids:
                a = db.get(Attachment, aid)
                if a is None or a.conversation_id != cid or a.status != "staged":
                    raise Invalid(f"attachment {aid} is not a staged upload in this conversation")
                prov = a.provenance or {}
                if prov.get("uploaded_by_token_id") or prov.get("ingest_stream_id"):
                    raise PermissionDenied(f"attachment {aid} belongs to an external token/stream")
    if principal.kind == "token" and principal.token_id:
        from ..models import ApiToken
        from . import recorder as rec_svc

        tok = db.get(ApiToken, principal.token_id)
        if tok is not None:
            rec_svc.check_message_rate(db, settings, tok)
    full_text = _format_clip_message(clean_title, clean_url, clean_site, body_md, note)
    saved_as_file = False
    if len(full_text) > min(INLINE_MARKDOWN_LIMIT, settings.max_message_chars) and can_upload:
        att_ids.insert(0, _save_markdown_attachment(db, settings, store, cid, clean_title, full_text, clean_url))
        excerpt = " ".join(body_md.split())[:260]
        summary_body = excerpt + ("\n\n（全文较长，已同时保存为 Markdown 附件）" if excerpt else "（全文已保存为 Markdown 附件）")
        msg_text = _format_clip_message(clean_title, clean_url, clean_site, summary_body, note)
        saved_as_file = True
    else:
        if len(full_text) > settings.max_message_chars:
            raise Invalid("正文超出消息长度限制，未保存。请启用附件上传或缩短正文 / "
                          "Clip too long. Nothing saved. Enable attachment uploads or shorten the text.")
        msg_text = full_text

    sender_meta: dict[str, Any] = {
        "original": {"origin": clean_site, "url": clean_url, "author": author},
    }
    if principal.kind == "token":
        sender_meta["token_name"] = principal.token_name
    msg, _ = conv_svc.post_message(
        db, cid, msg_text, att_ids,
        provenance=Provenance(
            source_kind="web_clip",
            provider=domain,
            sender=sender_meta,
            provider_metadata={
                "url": clean_url,
                "title": clean_title,
                "site_name": clean_site,
                "clipped_via": "browser_extension" if principal.kind == "token" else "web_client",
                "saved_as_file": saved_as_file,
                "mode": "selection" if selection.strip() else ("article" if markdown.strip() else "bookmark"),
            },
        ),
        author_user_id=principal.user_id if (principal.kind == "user" and principal.space_id is not None) else None,
        author_name=principal.username if (principal.kind == "user" and principal.space_id is not None) else None,
        max_chars=settings.max_message_chars,
        max_attachments=max(settings.max_attachments_per_message, len(att_ids)),
    )
    if principal.kind == "token" and principal.token_id:
        msg.created_by_token_id = principal.token_id
    should_index = conv_auto_index if (principal.kind == "token" and conversation_id) else (conv_auto_index or auto_index)
    if should_index and att_ids:
        idx_svc.request_index(db, settings, cid, att_ids)

    return {
        "conversation_id": cid,
        "message_id": msg.id,
        "title": clean_title,
        "url": clean_url,
        "saved_as_file": saved_as_file,
        "message": conv_svc.message_dict(msg),
    }
