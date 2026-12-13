/** Lightweight RFC-4180 CSV/TSV parser and JSON pretty-printer for read-only previews. */

export function parseDelimited(
  text: string,
  sep: "," | "\t",
  maxRows = 500,
  maxCols = 60,
): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuote = false;
  let truncated = false;
  const n = text.length;

  for (let i = 0; i < n; i++) {
    const ch = text[i];
    if (inQuote) {
      if (ch === '"') {
        if (i + 1 < n && text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuote = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuote = true;
    } else if (ch === sep) {
      if (row.length < maxCols) row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && i + 1 < n && text[i + 1] === "\n") i++;
      if (row.length < maxCols) row.push(cell);
      cell = "";
      if (row.some((c) => c !== "")) {
        rows.push(row);
        if (rows.length >= maxRows) {
          truncated = i + 1 < n;
          row = [];
          break;
        }
      }
      row = [];
    } else {
      cell += ch;
    }
  }
  if (!truncated && (cell.length > 0 || row.length > 0)) {
    if (row.length < maxCols) row.push(cell);
    if (row.some((c) => c !== "")) rows.push(row);
  }
  return { rows, truncated };
}

export function prettyJson(text: string): string | null {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return null;
  }
}

const SANDBOX_CSP_META =
  '<meta charset="utf-8">' +
  '<meta name="referrer" content="no-referrer">' +
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:;">';

/** Wrap raw HTML for display inside `<iframe sandbox="">` with external requests blocked. */
export function buildSandboxedHtmlDoc(rawHtml: string): string {
  const headRe = /<head\b[^>]*>/i;
  if (headRe.test(rawHtml)) {
    return rawHtml.replace(headRe, (m) => `${m}${SANDBOX_CSP_META}`);
  }
  return `<!doctype html><html><head>${SANDBOX_CSP_META}</head><body>${rawHtml}</body></html>`;
}

/** Wrap raw SVG markup for safe vector display inside `<iframe sandbox="">` (zero scripts / external fetches). */
export function buildSandboxedSvgDoc(rawSvg: string): string {
  return (
    `<!doctype html><html><head>${SANDBOX_CSP_META}` +
    `<style>html,body{margin:0;padding:16px;min-height:100%;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:transparent;}svg{max-width:100%;height:auto;display:block;}</style>` +
    `</head><body>${rawSvg}</body></html>`
  );
}
