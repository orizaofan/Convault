// Second pass: merge sentence fragments. In a JSX element whose children are only text, tr("…") calls and
// other expressions (no elements), the whole content becomes one tr() with placeholders.
import fs from "node:fs";
import ts from "typescript";

const CJK = /[一-鿿]/;
let total = 0;
for (const file of process.argv.slice(2)) {
  const code = fs.readFileSync(file, "utf8");
  const src = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const edits = [];
  const isTr = (e) => e && ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "tr" && e.arguments[0] && ts.isStringLiteral(e.arguments[0]);
  function visit(n) {
    if (ts.isJsxElement(n)) {
      const kids = n.children.filter((k) => !(ts.isJsxText(k) && !k.text.trim() && k.text.includes("\n")));
      const exprs = kids.filter((k) => ts.isJsxExpression(k));
      const trs = exprs.filter((k) => isTr(k.expression));
      const ok = kids.length > 1 && trs.length >= 1 && kids.every((k) => ts.isJsxText(k) || (ts.isJsxExpression(k) && k.expression && !ts.isJsxElement(k.expression) && !ts.isJsxSelfClosingElement(k.expression) && !(ts.isCallExpression(k.expression) && /\.map$/.test(k.expression.expression.getText(src))) && !/<\w/.test(k.expression.getText(src))));
      const textual = kids.some((k) => ts.isJsxText(k) && k.text.trim()) || trs.length > 1 || exprs.length > trs.length;
      if (ok && textual && !lineHas(n, "i18n-ignore")) {
        const used = new Map();
        const name = (expr) => {
          const t = expr.getText(src);
          let base = /^[A-Za-z_$][\w$]*$/.test(t) ? t : (t.match(/\.([A-Za-z_$][\w$]*)$/) || [, "v"])[1];
          let nm = base, i = 2;
          while (used.has(nm) && used.get(nm) !== t) nm = `${base}${i++}`;
          used.set(nm, t);
          return nm;
        };
        let msg = "";
        for (const k of n.children) {
          if (ts.isJsxText(k)) msg += k.text.includes("\n") && !k.text.trim() ? " " : k.text;
          else if (isTr(k.expression)) {
            let key = k.expression.arguments[0].text;
            const vars = k.expression.arguments[1];
            if (vars && ts.isObjectLiteralExpression(vars)) {
              for (const p of vars.properties) {
                const pn = p.name.getText(src);
                const val = ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer;
                const nm = name(val);
                key = key.split(`{${pn}}`).join(`{${nm}}`);
              }
            }
            msg += key;
          } else msg += `{${name(k.expression)}}`;
        }
        msg = msg.replace(/\s+/g, " ").trim();
        if (CJK.test(msg)) {
          const first = n.children[0], last = n.children[n.children.length - 1];
          const varsTxt = used.size ? `, { ${[...used].map(([k, v]) => (k === v ? k : `${k}: ${v}`)).join(", ")} }` : "";
          edits.push([first.pos, last.end, `{tr(${JSON.stringify(msg)}${varsTxt})}`]);
          return;
        }
      }
    }
    ts.forEachChild(n, visit);
  }
  function lineHas(n, s) {
    const line = src.getLineAndCharacterOfPosition(n.getStart(src)).line;
    return code.split("\n")[line].includes(s);
  }
  visit(src);
  if (!edits.length) continue;
  edits.sort((a, b) => b[0] - a[0]);
  let out = code;
  for (const [s, e, t] of edits) out = out.slice(0, s) + t + out.slice(e);
  fs.writeFileSync(file, out);
  total += edits.length;
  console.log(edits.length, file);
}
console.log("merged", total);
