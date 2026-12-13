import { fileKind, KindCat } from "../format";

// The glyph drawn on the page, in a 32×40 box (the page spans x 4–28, y 2.5–38.5).
const GLYPHS: Record<KindCat, JSX.Element | null> = {
  pdf: <path d="M10.5 15h11M10.5 18.5h11M10.5 22h7" />,
  doc: <path d="M10.5 15h11M10.5 18.5h11M10.5 22h11M10.5 25.5h6.5" />,
  text: <path d="M10.5 15h11M10.5 18.5h8M10.5 22h11M10.5 25.5h5" />,
  sheet: <path d="M10 14.5h12v11H10zM10 18.2h12M10 21.8h12M14 14.5v11" />,
  slides: <path d="M9.5 14.5h13v9h-13zM16 23.5v3M13 26.5h6M12.5 21v-2M15.5 21v-4M18.5 21v-3" />,
  archive: <path d="M15 7h2M16 9h2M15 11h2M16 13h2M15 15h2M14.5 17.5h3v4h-3z" />,
  image: (
    <>
      <path d="M9.5 15h13v11h-13z" />
      <path d="M10 24.5l3.6-4 2.6 2.6 2-2 3.3 3.4" />
      <circle cx="19" cy="18" r="1.1" />
    </>
  ),
  audio: <path d="M11 18.5v4M13.7 16v9M16.4 14v13M19.1 16.5v8M21.8 19v3" />,
  video: <path d="M13 15.5v9.5l8-4.75z" />,
  other: null,
};

/** A small document icon: a page with a folded corner, a glyph for the kind of file and its
 *  extension, in place of a coloured tile. */
export default function FileBadge({ name, mime, className = "" }: { name: string; mime: string | null; className?: string }) {
  const k = fileKind(name, mime);
  return (
    <div className={`file-badge ${className}`} aria-hidden="true">
      <svg viewBox="0 0 32 40" width="100%" height="100%">
        <path className="page" d="M7 2.5h13.5L28 10v26a2.5 2.5 0 0 1-2.5 2.5h-18.5A2.5 2.5 0 0 1 4.5 36V5A2.5 2.5 0 0 1 7 2.5z" />
        <path className="fold" d="M20.5 2.5V8a2 2 0 0 0 2 2H28" />
        <g className="glyph" stroke={k.color} fill={k.cat === "video" ? k.color : "none"}>
          {GLYPHS[k.cat]}
        </g>
      </svg>
      <span className="file-ext" style={{ color: k.color }}>
        {k.label}
      </span>
    </div>
  );
}
