// npm run i18n:check — fails on interface text without English, on Chinese interface strings outside
// t()/tr()/tk()/tIn(), and on placeholders that differ between the Chinese key and its English.
// User content is never in the source, so any Chinese literal here is interface text unless the line says
// "i18n-ignore" (language names, the fold table, comments). `--keys` prints every key as JSON.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const SKIP = new Set(["fold.ts", "en.ts", "docs.zh.ts"]);
const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff01-\uff5e]/; // ideographs, CJK punctuation (「」。、), full-width forms
const FNS = new Set(["t", "tr", "tk"]);

const files = [];
(function walk(d) {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|tsx)$/.test(f) && !SKIP.has(f) && !f.endsWith(".d.ts")) files.push(p);
  }
})(ROOT);

const keys = new Map(); // key -> first location
const problems = [];
for (const file of files) {
  const code = fs.readFileSync(file, "utf8");
  const src = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lines = code.split("\n");
  const at = (n) => `${path.relative(ROOT, file)}:${src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1}`;
  const ignored = (n) => lines[src.getLineAndCharacterOfPosition(n.getStart(src)).line].includes("i18n-ignore");
  const keyArg = (call) => {
    const name = ts.isIdentifier(call.expression) ? call.expression.text : null;
    if (FNS.has(name)) return call.arguments[0];
    if (name === "tIn") return call.arguments[1];
    return undefined;
  };
  function visit(n, inKey) {
    if (ts.isCallExpression(n)) {
      const k = keyArg(n);
      if (k && (ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k))) {
        if (!keys.has(k.text)) keys.set(k.text, at(k));
        n.arguments.forEach((a) => visit(a, a === k));
        visit(n.expression, false);
        return;
      }
    }
    if (!inKey && !ignored(n)) {
      if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isJsxText(n)) && CJK.test(n.text)) problems.push(`untranslated ${at(n)} ${JSON.stringify(n.text.trim().slice(0, 60))}`);
      if (ts.isTemplateExpression(n) && CJK.test(n.head.text + n.templateSpans.map((s) => s.literal.text).join(""))) problems.push(`untranslated ${at(n)} template`);
    }
    ts.forEachChild(n, (c) => visit(c, false));
  }
  visit(src, false);
}

// English: property names and values of EN in en.ts.
const enSrc = ts.createSourceFile("en.ts", fs.readFileSync(path.join(ROOT, "en.ts"), "utf8"), ts.ScriptTarget.Latest, true);
const en = new Map();
(function find(n) {
  if (ts.isVariableDeclaration(n) && n.name.getText(enSrc) === "EN" && n.initializer && ts.isObjectLiteralExpression(n.initializer)) {
    for (const p of n.initializer.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      const k = ts.isStringLiteral(p.name) ? p.name.text : p.name.getText(enSrc);
      const v = p.initializer;
      const texts = ts.isStringLiteral(v) || ts.isNoSubstitutionTemplateLiteral(v) ? [v.text] : ts.isObjectLiteralExpression(v) ? v.properties.map((q) => q.initializer?.text ?? "") : [];
      if (en.has(k)) problems.push(`duplicate English key ${JSON.stringify(k)}`);
      en.set(k, texts);
    }
  }
  ts.forEachChild(n, find);
})(enSrc);

if (process.argv.includes("--keys")) {
  console.log(JSON.stringify([...keys].filter(([k]) => !en.has(k)).map(([k, loc]) => [k, loc]), null, 1));
  process.exit(0);
}
const ph = (s) => [...new Set([...s.matchAll(/\{(\w+)(?:\|[^|}]*\|[^}]*)?\}/g)].map((m) => m[1]))].sort().join(",");
for (const [k, loc] of keys) {
  if (!CJK.test(k)) continue; // already English (e.g. a technical label)
  if (!en.has(k)) problems.push(`missing English ${loc} ${JSON.stringify(k)}`);
  else for (const v of en.get(k)) if (ph(v) !== ph(k)) problems.push(`placeholders differ ${loc} ${JSON.stringify(k)} -> ${JSON.stringify(v)}`);
}
// A count followed by a plural noun in a text with one form only reads "1 attachments": give it forms.
const COUNTED = /\{(\w+)\} (?:[a-z-]+ )?(?:messages|attachments|files|conversations|tokens|tasks|results|additions|inputs|questions|sources|originals|checks|times|tries|hours|minutes|days|lines|matches|items|rounds|versions|members|links|people|agents|records|runs|pages)\b/;
const NOT_COUNTS = new Set(["name", "title", "executor", "speaker", "original_name", "label", "message", "what", "kind"]);
for (const [k, texts] of en) if (texts.length === 1) { const m = texts[0].match(COUNTED); if (m && !NOT_COUNTS.has(m[1])) problems.push(`count without plural forms ${JSON.stringify(k)} -> ${JSON.stringify(texts[0])}`); }
for (const k of en.keys()) if (!keys.has(k)) problems.push(`unused English ${JSON.stringify(k)}`);
for (const p of problems) console.log(p);
console.log(`${keys.size} keys, ${en.size} English entries, ${problems.length} problem(s)`);
process.exit(problems.length ? 1 : 0);
