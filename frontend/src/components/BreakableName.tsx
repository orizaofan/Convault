import { ReactNode } from "react";

/** Soft breaks keep technical names readable without adding characters to copied text. */
export default function BreakableName({ name, file = false }: { name: string; file?: boolean }) {
  const extension = file ? name.match(/\.[a-z0-9]{1,12}$/i)?.[0] ?? "" : "";
  const stem = name.slice(0, name.length - extension.length);
  const parts: ReactNode[] = [];
  let start = 0;
  for (const match of stem.matchAll(/[_-]+|[a-z](?=[A-Z])/g)) {
    const end = match.index + match[0].length;
    parts.push(stem.slice(start, end), <wbr key={end} aria-hidden="true" />);
    start = end;
  }
  return <>{parts}{stem.slice(start)}{extension && <bdi className="filename-extension">{extension}</bdi>}</>;
}
