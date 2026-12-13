# Merge {chinese: english} entries (a JSON file or stdin) into src/en.ts, keeping existing ones.
import json, re, sys
from pathlib import Path
p = Path(__file__).resolve().parents[1] / "src" / "en.ts"
s = open(p, encoding="utf-8").read()
new = json.load(open(sys.argv[1], encoding="utf-8")) if len(sys.argv) > 1 else json.load(sys.stdin)
head, body = s.split("export const EN: Record<string, Entry> = {", 1)
body = body.rsplit("};", 1)[0]
cur = {}
for line in body.strip().splitlines():
    line = line.strip().rstrip(",")
    if not line: continue
    k, v = line.split(": ", 1) if line.startswith('"') else (None, None)
    m = re.match(r'^("(?:[^"\\]|\\.)*"): (.*)$', line)
    cur[json.loads(m.group(1))] = json.loads(m.group(2)) if not m.group(2).startswith("{ one") else m.group(2)
for k, v in new.items():
    cur[k] = v
def val(v):
    if isinstance(v, dict): return "{ one: %s, other: %s }" % (json.dumps(v["one"], ensure_ascii=False), json.dumps(v["other"], ensure_ascii=False))
    if isinstance(v, str) and v.startswith("{ one"): return v
    return json.dumps(v, ensure_ascii=False)
out = head + "export const EN: Record<string, Entry> = {\n" + "".join(f"  {json.dumps(k, ensure_ascii=False)}: {val(v)},\n" for k, v in cur.items()) + "};\n"
open(p, "w", encoding="utf-8").write(out)
print(len(cur), "entries")
