import { Fragment, ReactNode } from "react";

// Safe, zero-dependency Markdown renderer producing React elements only.
// Raw HTML tags in the source are never parsed or injected as DOM elements: they render as literal text.
// Links are restricted to http://, https://, mailto: and #fragment targets.

const SAFE_LINK = /^(https?:\/\/|mailto:|#)/i;
const INLINE_TOKEN =
  /(`[^`\n]+`|\*\*[^*\n]+?\*\*|(?<![\p{L}\p{N}_])__[^_\s](?:[^_\n]*?[^_\s])?__(?![\p{L}\p{N}_])|~~[^~\n]+?~~|\*[^*\s][^*\n]*?\*|(?<![\p{L}\p{N}_])_[^_\s](?:[^_\n]*?[^_\s])?_(?![\p{L}\p{N}_])|\[([^\]\n]+)\]\(([^)\s]+)\))/gu;

// Conversation mode keeps bare URLs and copyable code, but avoids interpreting
// identifiers, single stars, and isolated line numbers as formatting.
export interface ChatMarkdown {
  linkify: (text: string) => ReactNode;
  code: (language: string, text: string) => ReactNode;
}

const CHAT_INLINE = /(`[^`\n]+`|\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|\[([^\]\n]{1,512})\]\((https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\))/gi;
const NUMBERED = /^\s*\d+[.)]\s+/;
const CHAT_BLOCK = /^(?:\s{0,3}(?:#{1,6}\s+\S|>\s+|`{3,}|~{3,})|\s*[-*+]\s+\S)/;

export function chatFormat(text: string): "plain" | "markdown" | "large" {
  if (!text) return "plain";
  // Bound DOM expansion in a stream of untrusted messages, including very
  // wide tables with many short rows. Always preserve the complete source.
  if (text.length > 32000) return "large";
  const lines = text.split(/\r\n?|\n/);
  if (lines.length > 600 || lines.some(l => l.length > 8192)) return "large";
  if (text.search(CHAT_INLINE) >= 0) return "markdown";
  return lines.some((line, i) => CHAT_BLOCK.test(line) ||
    (i > 0 && ((NUMBERED.test(line) && NUMBERED.test(lines[i - 1])) ||
      (lines[i - 1].includes("|") && isTableDivider(line))))) ? "markdown" : "plain";
}

function inlineNodes(text: string, chat?: ChatMarkdown): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  function plain(value: string) {
    out.push(chat ? <Fragment key={k++}>{chat.linkify(value)}</Fragment> : value);
  }
  for (const m of text.matchAll(chat ? CHAT_INLINE : INLINE_TOKEN)) {
    const idx = m.index ?? 0;
    if (idx > last) plain(text.slice(last, idx));
    const tok = m[0];
    if (tok.startsWith("`")) {
      out.push(<code key={k++}>{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith("**") || tok.startsWith("__")) {
      out.push(<strong key={k++}>{inlineNodes(tok.slice(2, -2), chat)}</strong>);
    } else if (tok.startsWith("~~")) {
      out.push(<del key={k++}>{inlineNodes(tok.slice(2, -2), chat)}</del>);
    } else if (tok.startsWith("*") || tok.startsWith("_")) {
      out.push(<em key={k++}>{inlineNodes(tok.slice(1, -1), chat)}</em>);
    } else if (tok.startsWith("[") && m[2] && m[3]) {
      const href = m[3].trim();
      if (SAFE_LINK.test(href)) {
        out.push(
          <a key={k++} href={href} target={href.startsWith("#") ? undefined : "_blank"} rel={href.startsWith("#") ? undefined : "noopener noreferrer"}>
            {chat ? m[2] : inlineNodes(m[2])}
          </a>,
        );
      } else {
        out.push(tok);
      }
    } else {
      out.push(tok);
    }
    last = idx + tok.length;
  }
  if (last < text.length) plain(text.slice(last));
  return out;
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function isTableDivider(line: string): boolean {
  const t = line.trim();
  if (!t.includes("|")) return false;
  const cells = splitTableCells(t);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

export function renderMarkdown(lines: string[], chat?: ChatMarkdown, depth = 0): ReactNode {
  if (depth > 12) return <div style={{ whiteSpace: "pre-wrap" }}>{lines.join("\n")}</div>;
  const renderInline = (text: string) => inlineNodes(text, chat);
  const startsList = (at: number) => NUMBERED.test(lines[at]) &&
    (!chat || (at + 1 < lines.length && NUMBERED.test(lines[at + 1])));
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const marker = fence[1][0].repeat(fence[1].length);
      const lang = fence[2].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // closing fence
      blocks.push(chat ? <Fragment key={key++}>{chat.code(lang, codeLines.join("\n"))}</Fragment> : (
        <pre key={key++} className="md-pre" data-lang={lang || undefined}>
          <code>{codeLines.join("\n")}</code>
        </pre>
      ));
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={key++} />);
      i++;
      continue;
    }

    // ATX Heading
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      const content = renderInline(heading[2]);
      if (level === 1) blocks.push(<h1 key={key++}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={key++}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={key++}>{content}</h3>);
      else if (level === 4) blocks.push(<h4 key={key++}>{content}</h4>);
      else if (level === 5) blocks.push(<h5 key={key++}>{content}</h5>);
      else blocks.push(<h6 key={key++}>{content}</h6>);
      i++;
      continue;
    }

    // Pipe table
    if (line.includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const headers = splitTableCells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableCells(lines[i]));
        i++;
      }
      if (chat && (headers.length * (rows.length + 1) > 1500 || rows.some(row => row.length > headers.length))) {
        blocks.push(<pre className="md-pre" key={key++}>{lines.slice(i - rows.length - 2, i).join("\n")}</pre>);
        continue;
      }
      blocks.push(
        <div key={key++} className="md-table-wrap" tabIndex={chat ? 0 : undefined}>
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, ci) => (
                  <th key={ci}>{renderInline(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>{renderInline(r[ci] ?? "")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (/^\s{0,3}>\s?/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i++;
      }
      blocks.push(<blockquote key={key++}>{renderMarkdown(qLines, chat, depth + 1)}</blockquote>);
      continue;
    }

    // Unordered or task list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: ReactNode[] = [];
      let ik = 0;
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const raw = lines[i].replace(/^\s*[-*+]\s+/, "");
        const task = raw.match(/^\[([ xX])\]\s+(.*)$/);
        if (task) {
          const checked = task[1].toLowerCase() === "x";
          items.push(
            <li key={ik++} className="md-task">
              <input type="checkbox" checked={checked} disabled readOnly />
              <span>{renderInline(task[2])}</span>
            </li>,
          );
        } else {
          items.push(<li key={ik++}>{renderInline(raw)}</li>);
        }
        i++;
      }
      blocks.push(<ul key={key++}>{items}</ul>);
      continue;
    }

    // Ordered list
    if (startsList(i)) {
      const firstMatch = line.match(/^\s*(\d+)[.)]\s+/);
      const start = firstMatch ? Number(firstMatch[1]) : 1;
      const items: ReactNode[] = [];
      let ik = 0;
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(<li key={ik++}>{renderInline(lines[i].replace(/^\s*\d+[.)]\s+/, ""))}</li>);
        i++;
      }
      blocks.push(
        <ol key={key++} start={start !== 1 ? start : undefined}>
          {items}
        </ol>,
      );
      continue;
    }

    // Paragraph (consecutive plain lines)
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^\s{0,3}(#{1,6}\s+|`{3,}|~{3,}|>\s?|(?:-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) && !startsList(i) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1]))
    ) {
      pLines.push(lines[i]);
      i++;
    }
    if (!pLines.length) pLines.push(lines[i++]); // e.g. a heading marker without content
    blocks.push(
      <p key={key++}>
        {pLines.map((pl, pi) => (
          <Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className="md-rendered">{blocks}</div>;
}
