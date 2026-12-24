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

// The outer document owns the frame navigation policy. Never insert a policy
// into a user-supplied <head> or serve the attachment as a same-origin page.
export function buildSandboxedHtmlDoc(rawHtml: string, run = false): string {
  const header = (frames: string) => {
    const policy = [
      "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
      "connect-src 'none'", "worker-src 'none'", "manifest-src 'none'", "frame-src " + frames,
      "style-src 'unsafe-inline'", "img-src data: blob:", "font-src data:", "media-src data: blob:",
      "script-src " + (run ? "'unsafe-inline'" : "'none'"),
    ].join("; ");
    return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">` +
      '<meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off">';
  };
  if (run) return header("'none'") + rawHtml;
  const child = (header("'none'") + rawHtml).replace(/&/g, "&amp;").replace(/"/g, "&quot;")
    .replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return header("about:") + '<style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>' +
    `<iframe title="HTML" sandbox="" referrerpolicy="no-referrer" srcdoc="${child}"></iframe>`;
}

/** Wrap raw SVG markup for safe vector display inside `<iframe sandbox="">` (zero scripts / external fetches). */
export function buildSandboxedSvgDoc(rawSvg: string): string {
  return (
    `<!doctype html><html><head>${SANDBOX_CSP_META}` +
    `<style>html,body{margin:0;padding:16px;min-height:100%;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:transparent;}svg{max-width:100%;height:auto;display:block;}</style>` +
    `</head><body>${rawSvg}</body></html>`
  );
}
