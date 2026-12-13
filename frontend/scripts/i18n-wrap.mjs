// One-off codemod (2026-11): wrap Chinese interface strings in t() / tk(). Run: node scripts/i18n-wrap.mjs <file...>
// - JSX text, JSX attribute strings and string / template literals with Chinese characters.
// - A JSX element whose children are only text and simple {expressions} becomes ONE sentence with
//   placeholders, so the translation can reorder it: <p>打开 {n} 次</p> -> <p>{t("打开 {n} 次", { n })}</p>.
// - Literals outside any function (module constants, evaluated once) get tk("…"): the key is registered but
//   the value stays Chinese; their use sites must call t(). Reported for review, as are comparisons.
// Lines with "i18n-ignore" and comments are left alone.
import fs from "node:fs";
import ts from "typescript";

const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff01-\uff5e]/;
const report = [];

function nameFor(expr, src, used) {
  const text = expr.getText(src);
  let base = /^[A-Za-z_$][\w$]*$/.test(text) ? text : /\.([A-Za-z_$][\w$]*)$/.test(text) ? text.match(/\.([A-Za-z_$][\w$]*)$/)[1] : "v";
  if (/^(length|size)$/.test(base)) base = "n";
  let name = base, i = 2;
  while (used.has(name) && used.get(name) !== text) name = `${base}${i++}`;
  used.set(name, text);
  return name;
}
const q = (s) => JSON.stringify(s);
const varsObj = (used) => (used.size ? `, { ${[...used].map(([k, v]) => (k === v ? k : `${k}: ${v}`)).join(", ")} }` : "");

function inFunction(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p)) return true;
  }
  return false;
}

function transform(file) {
  const code = fs.readFileSync(file, "utf8");
  const src = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lines = code.split("\n");
  const ignored = (node) => lines[src.getLineAndCharacterOfPosition(node.getStart(src)).line].includes("i18n-ignore");
  const edits = []; // [start, end, text]
  const fn = (node) => (inFunction(node) ? "tr" : "tk");
  const where = (node) => `${file}:${src.getLineAndCharacterOfPosition(node.getStart(src)).line + 1}`;

  function isTCall(node) {
    const p = node.parent;
    return p && ts.isCallExpression(p) && ts.isIdentifier(p.expression) && (p.expression.text === "tr" || p.expression.text === "tk" || p.expression.text === "t");
  }

  function jsxChildren(el) {
    // Only text and simple expressions (no elements): one sentence.
    const kids = el.children;
    if (!kids.length || !kids.some((k) => ts.isJsxText(k) && CJK.test(k.text))) return false;
    if (!kids.every((k) => ts.isJsxText(k) || (ts.isJsxExpression(k) && k.expression && !ts.isJsxElement(k.expression) && !ts.isConditionalExpression(k.expression) && !ts.isBinaryExpression(k.expression) && !(ts.isCallExpression(k.expression) && /\.map$/.test(k.expression.expression.getText(src)))))) return false;
    if (kids.some((k) => ts.isJsxExpression(k) && k.expression && (ts.isStringLiteral(k.expression) || ts.isTemplateExpression(k.expression)))) return false;
    if (ignored(el)) return true;
    const used = new Map();
    let msg = "";
    for (const k of kids) {
      if (ts.isJsxText(k)) msg += k.text;
      else msg += `{${nameFor(k.expression, src, used)}}`;
    }
    const lead = msg.match(/^\s*/)[0], trail = msg.match(/\s*$/)[0];
    const core = msg.trim().replace(/\s*\n\s*/g, " ");
    const start = kids[0].getStart(src), end = kids[kids.length - 1].getEnd();
    const pre = lead.includes("\n") ? "" : lead, post = trail.includes("\n") ? "" : trail;
    edits.push([kids[0].pos, end, `${pre}{${fn(el)}(${q(core)}${varsObj(used)})}${post}`]);
    void start;
    return true;
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isJsxElement(node) && jsxChildren(node)) return; // handled as one sentence
    if (ts.isJsxText(node) && CJK.test(node.text) && !ignored(node)) {
      const lead = node.text.match(/^\s*/)[0], trail = node.text.match(/\s*$/)[0];
      const core = node.text.trim().replace(/\s*\n\s*/g, " ");
      edits.push([node.pos, node.end, `${lead.includes("\n") ? lead : lead}{${fn(node)}(${q(core)})}${trail}`]);
      report.push(`jsx-part ${where(node)} ${q(core)}`);
      return;
    }
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && CJK.test(node.text) && !ignored(node) && !isTCall(node)) {
      const p = node.parent;
      if (ts.isLiteralTypeNode(p) || (ts.isPropertyAssignment(p) && p.name === node) || ts.isElementAccessExpression(p)) return;
      const eq = ts.isBinaryExpression(p) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(p.operatorToken.kind);
      if (eq || ts.isCaseClause(p)) {
        report.push(`compare ${where(node)} ${q(node.text)}`);
        return;
      }
      const repl = `${fn(node)}(${q(node.text)})`;
      edits.push([node.getStart(src), node.getEnd(), ts.isJsxAttribute(p) ? `{${repl}}` : repl]);
      if (fn(node) === "tk") report.push(`module ${where(node)} ${q(node.text)}`);
      return;
    }
    if (ts.isTemplateExpression(node) && CJK.test(node.getText(src)) && !ignored(node) && !isTCall(node)) {
      const used = new Map();
      let msg = node.head.text;
      for (const span of node.templateSpans) msg += `{${nameFor(span.expression, src, used)}}` + span.literal.text;
      edits.push([node.getStart(src), node.getEnd(), `${fn(node)}(${q(msg)}${varsObj(used)})`]);
      if (fn(node) === "tk") report.push(`module ${where(node)} ${q(msg)}`);
      return; // nested templates inside spans keep their own text (rare; reviewed by the checker)
    }
    ts.forEachChild(node, visit);
  }
  visit(src);
  if (!edits.length) return 0;
  edits.sort((a, b) => b[0] - a[0]);
  let out = code;
  for (const [s, e, text] of edits) out = out.slice(0, s) + text + out.slice(e);
  if (!/from "(\.\.\/|\.\/)i18n"/.test(out)) {
    const rel = file.includes("/components/") ? "../i18n" : "./i18n";
    const needTk = /\btk\(/.test(out), needT = /\btr\(/.test(out);
    const names = [needT && "tr", needTk && "tk"].filter(Boolean).join(", ");
    const lastImport = [...out.matchAll(/^import .*;$/gm)].pop();
    const at = lastImport ? lastImport.index + lastImport[0].length : 0;
    out = out.slice(0, at) + `\nimport { ${names} } from "${rel}";` + out.slice(at);
  }
  fs.writeFileSync(file, out);
  return edits.length;
}

let total = 0;
for (const f of process.argv.slice(2)) {
  const n = transform(f);
  total += n;
  console.log(`${n}\t${f}`);
}
fs.writeFileSync(process.env.REPORT ?? "/dev/stdout", report.join("\n") + "\n");
console.error(`edits: ${total}`);
