import { fileKind, type KindCat } from "../format";

type FileTone = "blue" | "slate" | "green" | "purple";

// Reuse the same four tones across all sizes and surfaces.
const marks: Record<KindCat, { tone: FileTone; glyph: JSX.Element }> = {
  web: {
    tone: "blue",
    glyph: (
      <>
        <circle cx="12" cy="12" r="9.25" />
        <ellipse cx="12" cy="12" rx="4" ry="9.25" />
        <path d="M3 12h18" />
      </>
    ),
  },
  pdf: {
    tone: "slate",
    glyph: <path d="M5 4.5A2 2 0 0 1 7 2.5h7l5 5v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2zM14 3v5h5M8.5 12h7m-7 4h5" />,
  },
  doc: {
    tone: "slate",
    glyph: <path d="M4 20h16M4.5 16.5l1-4 10-10q1-1 2 0l2 2q1 1 0 2l-10 10-5 1zM14 4l5 5" />,
  },
  sheet: {
    tone: "green",
    glyph: <><rect x="2.5" y="3.5" width="19" height="17" rx="3" /><path d="M3 9h18M3 14.8h18M10 9v11" /></>,
  },
  slides: {
    tone: "purple",
    glyph: <><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M12 17v4M8 21h8M6 13l4-4 3 2 5-5" /></>,
  },
  archive: {
    tone: "blue",
    glyph: <><rect x="2" y="3.5" width="20" height="5" rx="1.7" /><path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9M10 13h4" /></>,
  },
  image: {
    tone: "purple",
    glyph: (
      <>
        <rect x="2.5" y="3" width="19" height="18" rx="3" />
        <circle cx="8" cy="8.5" r="1.5" />
        <path d="m3 17 5-4 3 2 5-6 5 6" />
      </>
    ),
  },
  audio: { tone: "purple", glyph: <path d="M3 10v4m4.5-8v12M12 2v20m4.5-15v10M21 9v6" /> },
  video: {
    tone: "purple",
    glyph: <><rect x="2" y="5" width="14" height="14" rx="3" /><path d="m16 10 6-4v12l-6-4" /></>,
  },
  code: { tone: "blue", glyph: <path d="m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16" /> },
  text: { tone: "slate", glyph: <path d="M3 5h18M3 10h18M3 15h18M3 20h11" /> },
  other: { tone: "slate", glyph: <path d="M5 4.5a2 2 0 0 1 2-2h7l5 5v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2zM14 3v5h5" /> },
};

export default function FileBadge({ name, mime, className = "", video }: {
  name: string; mime: string | null; className?: string; video?: boolean;
}) {
  const kind = video ? "video" : fileKind(name, mime).cat;
  const { tone, glyph } = marks[kind];
  return (
    <svg className={`file-badge ${className}`} viewBox="0 0 32 32" data-kind={kind} data-tone={tone}
      aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="8" fill="var(--file-bg)" />
      <g transform="translate(8 8) scale(.666667)" fill="none" stroke="currentColor"
        strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round">
        {glyph}
      </g>
    </svg>
  );
}
