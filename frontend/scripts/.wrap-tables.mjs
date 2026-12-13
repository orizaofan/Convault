import fs from "node:fs";
import ts from "typescript";
for (const file of process.argv.slice(2)) {
  let code = fs.readFileSync(file, "utf8");
  const src = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const edits = [];
  for (const st of src.statements) {
    if (!ts.isVariableStatement(st) || !/\btk\(/.test(st.getText(src))) continue;
    for (const d of st.declarationList.declarations) {
      if (!d.initializer || !ts.isObjectLiteralExpression(d.initializer) && !ts.isArrayLiteralExpression(d.initializer)) { console.log("skip", file, d.name.getText(src)); continue; }
      edits.push([d.initializer.getStart(src), d.initializer.getEnd()]);
    }
  }
  if (!edits.length) continue;
  edits.sort((a, b) => b[0] - a[0]);
  for (const [s, e] of edits) code = code.slice(0, s) + "localized(" + code.slice(s, e) + ")" + code.slice(e);
  code = code.replace(/import \{ ([^}]*) \} from "(\.\.\/|\.\/)i18n";/, (m, names, rel) => `import { ${[...new Set([...names.split(", "), "localized"])].join(", ")} } from "${rel}i18n";`);
  fs.writeFileSync(file, code);
  console.log(edits.length, file);
}
