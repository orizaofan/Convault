import { KeyboardEvent, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, url } from "../api";
import { formatBytes } from "../format";
import { tr } from "../i18n";
import { renderMarkdown } from "../markdown";
import HtmlPreview from "./HtmlPreview";
import CostSheet, { costItems } from "./CostSheet";
import { parseDelimited, prettyJson } from "../tabular";
import Icon from "./Icon";

// A file shown as text, read-only (2026-11-14). The server sends the first bytes of the original as they
// are (GET /api/attachments/{id}/text: bounded, refused for binary content); they are decoded here with
// the encoding the user picks, so nothing is converted on the way. HTML starts inert. Only a complete standalone file
// can opt in to isolated execution. The source view always uses text nodes.

const MAX_BYTES = 512 * 1024;
const MAX_LINES = 10_000;

export const ENCODINGS: [string, string][] = [
  ["utf-8", "UTF-8"],
  ["gb18030", "GB18030"],
  ["utf-16le", "UTF-16 LE"],
  ["utf-16be", "UTF-16 BE"],
  ["windows-1252", "Windows-1252"],
];

type Load =
  | { state: "loading" }
  | { state: "ready"; bytes: Uint8Array; truncated: boolean; total: number }
  | { state: "error"; status: number; message: string };

/** The encoding the bytes announce (byte-order mark), or UTF-8 if they decode as UTF-8, else GB18030. */
function guessEncoding(b: Uint8Array, truncated: boolean): { encoding: string; guessed: boolean } {
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return { encoding: "utf-8", guessed: false };
  if (b[0] === 0xff && b[1] === 0xfe) return { encoding: "utf-16le", guessed: false };
  if (b[0] === 0xfe && b[1] === 0xff) return { encoding: "utf-16be", guessed: false };
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b, { stream: truncated });
    return { encoding: "utf-8", guessed: false };
  } catch {
    return { encoding: "gb18030", guessed: true };
  }
}

function Highlight({ line, term }: { line: string; term: string }) {
  if (!term) return <>{line || " "}</>;
  const lower = line.toLocaleLowerCase();
  const out: ReactNode[] = [];
  let pos = 0;
  for (let at = lower.indexOf(term); at !== -1 && out.length < 400; at = lower.indexOf(term, pos)) {
    out.push(line.slice(pos, at), <mark key={at}>{line.slice(at, at + term.length)}</mark>);
    pos = at + term.length;
  }
  out.push(line.slice(pos));
  return <>{out}</>;
}

export default function TextPreview({ id, name, size, onClose }: { id: string; name: string; size: number; onClose: () => void }) {
  const isMarkdown = /\.(md|markdown)$/i.test(name);
  const isCsv = /\.csv$/i.test(name);
  const isTsv = /\.tsv$/i.test(name);
  const isJson = /\.json$/i.test(name);
  const isHtml = /\.html?$/i.test(name);
  const hasRichDefault = isMarkdown || isCsv || isTsv || isJson || isHtml;
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [encoding, setEncoding] = useState("utf-8");
  const [guessed, setGuessed] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [mode, setMode] = useState<"rendered" | "source" | "calculate">(() => (hasRichDefault ? "rendered" : "source"));
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState(0);
  const [copied, setCopied] = useState<"" | "ok" | "failed">("");
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMode(hasRichDefault ? "rendered" : "source");
  }, [id, hasRichDefault]);

  useEffect(() => {
    const abort = new AbortController();
    setLoad({ state: "loading" });
    setCopied("");
    (async () => {
      const r = await fetch(url(`/api/attachments/${id}/text?max_bytes=${isHtml ? 2 * 1024 * 1024 : MAX_BYTES}`), { credentials: "same-origin", signal: abort.signal });
      if (!r.ok) {
        let message = "";
        try {
          message = ((await r.json()) as { code?: string; detail?: string }).code ?? "";
        } catch {
          /* not JSON */
        }
        throw new ApiError(r.status, message);
      }
      const bytes = new Uint8Array(await r.arrayBuffer());
      const truncated = r.headers.get("X-Truncated") === "1";
      const g = guessEncoding(bytes, truncated);
      setEncoding(g.encoding);
      setGuessed(g.guessed);
      setLoad({ state: "ready", bytes, truncated, total: Number(r.headers.get("X-Total-Bytes")) || bytes.length });
    })().catch((e) => {
      if (abort.signal.aborted) return;
      setLoad({ state: "error", status: e instanceof ApiError ? e.status : 0, message: (e as Error).message });
    });
    return () => abort.abort();
  }, [id, attempt, isHtml]);

  const ready = load.state === "ready" ? load : null;
  const text = useMemo(() => {
    if (!ready) return "";
    try {
      return new TextDecoder(encoding).decode(ready.bytes, { stream: ready.truncated });
    } catch {
      return new TextDecoder("utf-8").decode(ready.bytes, { stream: ready.truncated });
    }
  }, [ready, encoding]);
  const allLines = useMemo(() => text.replace(/^﻿/, "").split(/\r\n|\n|\r/), [text]);
  const lines = allLines.length > MAX_LINES ? allLines.slice(0, MAX_LINES) : allLines;
  const cut = !!ready && (ready.truncated || (allLines.length > MAX_LINES && (!isHtml || mode === "source")));
  const tableData = useMemo(
    () => (isCsv || isTsv ? parseDelimited(text.replace(/^\uFEFF/, ""), isTsv ? "\t" : ",") : null),
    [isCsv, isTsv, text],
  );
  const formattedJsonLines = useMemo(() => {
    if (!isJson || !ready) return null;
    const p = prettyJson(text.replace(/^\uFEFF/, ""));
    return p ? p.split("\n") : null;
  }, [isJson, ready, text]);
  const canRenderRich =
    isMarkdown ||
    isHtml ||
    ((isCsv || isTsv) && !!tableData && tableData.rows.length > 0) ||
    (isJson && !!formattedJsonLines);
  const complete = !!ready && !ready.truncated && ready.bytes.length === ready.total && ready.total === size && !text.includes("�");
  const items = useMemo(() => complete && tableData && !tableData.truncated
    ? costItems(tableData.rows) : null, [tableData, complete]);
  const effectiveMode = mode === "calculate" && !items ? "rendered" : canRenderRich ? mode : "source";
  const htmlPage = isHtml && effectiveMode === "rendered";
  const term = query.toLocaleLowerCase();
  const hits = useMemo(() => (term ? lines.flatMap((l, i) => (l.toLocaleLowerCase().includes(term) ? [i] : [])) : []), [lines, term]);
  const undecodable = text.includes("�");

  // Bring the current match into view.
  useEffect(() => {
    if (!hits.length) return;
    const li = scroller.current?.querySelector<HTMLElement>(`li[data-line="${hits[Math.min(hit, hits.length - 1)]}"]`);
    li?.scrollIntoView({ block: "center" });
  }, [hit, hits]);

  function onFindKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && hits.length) {
      e.preventDefault();
      setHit((h) => (h + (e.shiftKey ? hits.length - 1 : 1)) % hits.length);
    } else if (e.key === "Escape") {
      // First Esc clears the search; the next one closes the viewer.
      e.preventDefault();
      e.stopPropagation();
      if (query) setQuery("");
      else onClose();
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied("ok");
    } catch {
      setCopied("failed");
    }
  }

  const download = (
    <a className="btn small" href={url(`/api/attachments/${id}/content`)} download={name}>
      <Icon name="download" size={15} /> {tr("下载原文件")}
    </a>
  );

  if (load.state === "loading")
    return (
      <div className="text-preview-state" role="status">
        {tr("正在读取文本…")}
      </div>
    );
  if (load.state === "error") {
    const why =
      load.status === 415
        ? tr("这个文件的内容不是文本，无法按文本显示。")
        : load.status === 404
          ? tr("找不到这个文件，或你已没有访问权限。")
          : load.status === 410
            ? tr("原文件已不在存储中。")
            : load.status === 401
              ? tr("登录已过期，请重新登录。")
              : tr("读取失败（{v}）。", { v: load.status || tr("网络中断") });
    return (
      <div className="text-preview-state" role="alert">
        <p>{why}</p>
        <div className="row">
          {load.status !== 415 && load.status !== 404 && load.status !== 410 && (
            <button className="btn small" onClick={() => setAttempt((n) => n + 1)}>{tr("重试")}</button>
          )}
          {load.status === 415 && download}
        </div>
      </div>
    );
  }
  if (load.bytes.length === 0)
    return (
      <div className="text-preview-state" role="status">
        {tr("这是一个空文件（0 字节）。")}
      </div>
    );

  return (
    <section className="text-preview" aria-label={tr("文本预览：{name}", { name })}>
      <div className="text-preview-toolbar" role="toolbar" aria-label={tr("文本预览工具")}>
        {canRenderRich && (
          <span className="seg text-md-seg" role="group" aria-label={tr("显示方式")}>
            <button type="button" className={effectiveMode === "rendered" ? "active" : ""} aria-pressed={effectiveMode === "rendered"} onClick={() => setMode("rendered")}>
              {isMarkdown ? tr("排版") : isHtml ? tr("页面") : isJson ? tr("格式化") : tr("表格")}
            </button>
            {items && <button className={effectiveMode === "calculate" ? "active" : ""} aria-pressed={effectiveMode === "calculate"}
              onClick={() => setMode("calculate")}>{tr("试算")}</button>}
            <button type="button" className={effectiveMode === "source" ? "active" : ""} aria-pressed={effectiveMode === "source"} onClick={() => setMode("source")}>
              {tr("原文")}
            </button>
          </span>
        )}
        {effectiveMode !== "calculate" && !htmlPage && <>
          <span className="text-find">
            <Icon name="search" size={14} />
            <input
              type="search"
              value={query}
              onChange={(e) => {
                const nextQ = e.target.value;
                setQuery(nextQ);
                setHit(0);
                if (nextQ && mode === "rendered") setMode("source");
              }}
              onKeyDown={onFindKey}
              placeholder={tr("在文件中查找")}
              aria-label={tr("在文件中查找")}
            />
            {query && (
              <span className="muted small" aria-live="polite">
                {hits.length ? tr("第 {i} 处，共 {n} 行", { i: Math.min(hit, hits.length - 1) + 1, n: hits.length }) : tr("没有匹配")}
              </span>
            )}
          </span>
          {/* Clean UTF-8 in its formatted view needs no encoding choice; the original view always offers it. */}
          {(effectiveMode === "source" || guessed || undecodable || encoding !== "utf-8") && <select
            className="text-encoding"
            value={encoding}
            onChange={(e) => {
              setEncoding(e.target.value);
              setGuessed(false);
            }}
            aria-label={tr("文字编码")}
          >
            {ENCODINGS.map(([v, label]) => (
              <option key={v} value={v}>{label}</option>
            ))}
          </select>}
          {effectiveMode === "source" && (
            <button className="btn small" aria-pressed={wrap} onClick={() => setWrap((w) => !w)}>{tr("自动换行")}</button>
          )}
          <button className="btn small" onClick={copy}>{copied === "ok" ? tr("已复制") : tr("复制")}</button>
        </>}
      </div>
      {copied === "failed" && <div className="text-preview-note error-text" role="alert">{tr("无法复制，请选择文字后手动复制。")}</div>}
      {(guessed || undecodable) && (
        <div className="text-preview-note" role="note">
          {guessed ? tr("内容不是有效的 UTF-8，已按 GB18030 显示；如有乱码，请换一种编码。") : tr("部分字符无法用 {v} 识别，可尝试其他编码。", { v: ENCODINGS.find(([v]) => v === encoding)?.[1] ?? encoding })}
        </div>
      )}
      <div className={`text-preview-scroll${wrap ? " wrap" : ""}${effectiveMode === "rendered" && (isMarkdown || isCsv || isTsv || isHtml) ? " rendered" : ""}`} ref={scroller} tabIndex={0} role="document" aria-label={effectiveMode === "calculate" ? tr("试算") : isHtml && effectiveMode === "rendered" ? name : isMarkdown && effectiveMode === "rendered" ? tr("Markdown 排版预览（只读）") : tr("文件原文（只读）")}>
        {items && <div hidden={effectiveMode !== "calculate"}><CostSheet key={encoding} original={items} /></div>}
        {effectiveMode === "calculate" ? null : isMarkdown && effectiveMode === "rendered" ? (
          renderMarkdown(lines)
        ) : isHtml && effectiveMode === "rendered" ? (
          <HtmlPreview key={encoding} text={text} name={name} complete={complete} />
        ) : (isCsv || isTsv) && effectiveMode === "rendered" && tableData && tableData.rows.length > 0 ? (
          <div className="office-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="row-num">#</th>
                  {tableData.rows[0].map((cell, ci) => (
                    <th key={ci}>{cell}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tableData.rows.slice(1).map((row, ri) => (
                  <tr key={ri}>
                    <td className="row-num">{ri + 2}</td>
                    {tableData.rows[0].map((_, ci) => (
                      <td key={ci}>{row[ci] ?? ""}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : isJson && effectiveMode === "rendered" && formattedJsonLines ? (
          <ol>
            {formattedJsonLines.slice(0, MAX_LINES).map((l, i) => (
              <li key={i} data-line={i}>
                <code>{l || " "}</code>
              </li>
            ))}
          </ol>
        ) : (
          <ol>
            {lines.map((l, i) => (
              <li key={i} data-line={i} className={hits.length && hits[Math.min(hit, hits.length - 1)] === i ? "current" : undefined}>
                <code>
                  <Highlight line={l} term={term} />
                </code>
              </li>
            ))}
          </ol>
        )}
      </div>
      {effectiveMode !== "calculate" && (!htmlPage || load.truncated) && <footer className="text-preview-note">
        <span>
          {tr("只读预览")} · {tr("{n} 行", { n: lines.length })} · {formatBytes(size)}
        </span>
        {cut && (
          <span className="text-preview-cut">
            {tr("只显示了前 {v}（最多 {n} 行），完整内容请下载原文件。", { v: formatBytes(Math.min(load.bytes.length, isHtml ? 2 * 1024 * 1024 : MAX_BYTES)), n: MAX_LINES })} {download}
          </span>
        )}
      </footer>}
    </section>
  );
}
