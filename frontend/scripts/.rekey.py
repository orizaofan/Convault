# Rename a Chinese key in the sources and en.ts (keeps its English unless a new one is given).
import json, sys, glob
old, new = sys.argv[1], sys.argv[2]
n = 0
for f in glob.glob("src/**/*.ts*", recursive=True):
    s = open(f, encoding="utf-8").read()
    q = json.dumps(old, ensure_ascii=False)
    if q in s and not f.endswith("en.ts"):
        s = s.replace(q, json.dumps(new, ensure_ascii=False)); n += 1
        open(f, "w", encoding="utf-8").write(s)
p = "src/en.ts"; s = open(p, encoding="utf-8").read()
s = s.replace("  " + json.dumps(old, ensure_ascii=False) + ":", "  " + json.dumps(new, ensure_ascii=False) + ":", 1)
open(p, "w", encoding="utf-8").write(s)
print(n, "files")
