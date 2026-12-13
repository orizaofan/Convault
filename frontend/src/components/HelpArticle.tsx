import { useEffect, useRef, useState } from "react";
import { HELP_DOCS_EN } from "../help/docs.en";
import { HELP_DOCS_ZH } from "../help/docs.zh";
import type { HelpBlock, HelpConfig, HelpDoc, HelpTopicId } from "../help/types";
import { tr, useLocale } from "../i18n";
import { notify } from "./Dialog";
import Icon from "./Icon";

export function useHelpDocs(): Record<HelpTopicId, HelpDoc> {
  const lang = useLocale();
  return lang === "zh" ? HELP_DOCS_ZH : HELP_DOCS_EN;
}

function httpAddress(value: unknown): string | null {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return null;
  try {
    new URL(value);
    return value;
  } catch {
    return null;
  }
}

function baseFromStandardMcp(mcp: string | null): string | null {
  if (!mcp) return null;
  const { origin, pathname } = new URL(mcp);
  return /\/mcp\/?$/.test(pathname) ? origin + pathname.replace(/\/mcp\/?$/, "") : null;
}

function resolveCode(code: string, base: string | null, mcp: string | null): string | null {
  if ((!base && code.includes("{{baseUrl}}")) || (!mcp && code.includes("{{mcpUrl}}"))) return null;
  return code.replace(/{{baseUrl}}/g, () => base ?? "").replace(/{{mcpUrl}}/g, () => mcp ?? "");
}

function CodeBlock({ code, label }: { code: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      notify(tr("剪贴板不可用，请手动复制"), "error");
    }
  };
  return (
    <div className="help-code-wrap">
      {label && <div className="muted small" style={{ marginBottom: 4 }}>{label}</div>}
      <button type="button" tabIndex={0} className="btn small ghost help-code-copy" onClick={copy}>
        <Icon name={copied ? "check" : "copy"} size={13} />
        {copied ? tr("已复制") : tr("复制")}
      </button>
      <pre><code>{code}</code></pre>
    </div>
  );
}

function renderBlock(block: HelpBlock, idx: number, base: string | null, mcp: string | null) {
  switch (block.kind) {
    case "p":
      return <p key={idx}>{block.text}</p>;
    case "ul":
      return (
        <ul key={idx}>
          {block.items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      );
    case "ol":
      return (
        <ol key={idx}>
          {block.items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ol>
      );
    case "code": {
      const code = resolveCode(block.code, base, mcp);
      return code === null ? null : <CodeBlock key={idx} code={code} label={block.label} />;
    }
    case "callout":
      return (
        <div key={idx} className={`help-callout ${block.tone === "warn" ? "warn" : ""}`}>
          {block.text}
        </div>
      );
    case "table":
      return (
        <div key={idx} className="table-wrap">
          <table>
            <thead>
              <tr>
                {block.headers.map((h, i) => (
                  <th key={i}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci}>{ci === 0 ? <strong>{cell}</strong> : cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

export default function HelpArticle({
  doc,
  config,
  anchor,
  scrollNonce,
  compact = false,
}: {
  doc: HelpDoc;
  config: HelpConfig;
  anchor?: string;
  scrollNonce?: number;
  compact?: boolean;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const previousSectionHref = useRef("");
  const mcp = httpAddress(config.data?.mcp_url);
  // Older responses may only advertise the standard /mcp endpoint, including a deployment prefix.
  const base = httpAddress(config.data?.public_base_url)?.replace(/\/+$/, "")
    ?? baseFromStandardMcp(mcp);

  function scrollToSection(id: string) {
    const heading = rootRef.current?.querySelector<HTMLElement>(`[data-help-section="${CSS.escape(id)}"] > h2`);
    if (!heading) return;
    // The drawer keeps focus on its close button. On the full page, Tab continues from the chapter.
    if (!compact) heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: "start" });
  }

  useEffect(() => {
    if (anchor) {
      scrollToSection(anchor);
    } else if (!compact && previousSectionHref.current && rootRef.current?.contains(document.activeElement)) {
      // Back to the overview: let the reader continue from the corresponding table-of-contents link.
      rootRef.current.querySelector<HTMLAnchorElement>(`.help-toc a[href="${CSS.escape(previousSectionHref.current)}"]`)?.focus({ preventScroll: true });
    }
    previousSectionHref.current = anchor ? `#/help/${doc.id}?section=${encodeURIComponent(anchor)}` : "";
  }, [doc.id, anchor, scrollNonce, compact]);

  return (
    <article className="help-article" ref={rootRef}>
      <header className="help-article-header">
        <h1>{doc.title}</h1>
        <p>{doc.subtitle}</p>
        {!compact && doc.sections.length > 1 && (
          <nav className="help-toc" aria-label={tr("章节目录")}>
            {doc.sections.map((sec) => (
              <a
                key={sec.id}
                href={`#/help/${doc.id}?section=${encodeURIComponent(sec.id)}`}
                onClick={(e) => {
                  if (e.currentTarget.hash === location.hash) scrollToSection(sec.id);
                }}
              >
                {sec.heading}
              </a>
            ))}
          </nav>
        )}
      </header>

      {doc.sections.map((sec) => (
        <section key={sec.id} data-help-section={sec.id}>
          <h2 tabIndex={compact ? undefined : -1}>{sec.heading}</h2>
          {sec.blocks.some(b => b.kind === "code" && resolveCode(b.code, base, mcp) === null) && (
            config.loading
              ? <p className="muted small" role="status">{tr("正在读取实例地址…")}</p>
              : <div className="inline-alert" role="alert">
                  <span>{tr("无法读取此实例的连接地址。")}</span>
                  <button type="button" tabIndex={0} className="btn small" onClick={config.retry}>{tr("重试")}</button>
                </div>
          )}
          {sec.blocks.map((b, i) => renderBlock(b, i, base, mcp))}
        </section>
      ))}
    </article>
  );
}
