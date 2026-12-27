
import { intlLocale, tr } from "./i18n";

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

const pad = (n: number) => String(n).padStart(2, "0");

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date();
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return tr("今天");
  if (d.toDateString() === y.toDateString()) return tr("昨天");
  // The browser's own time zone in either language; only the wording follows the language.
  return new Intl.DateTimeFormat(intlLocale(), { year: "numeric", month: "long", day: "numeric" }).format(d);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "3 小时前", "2 周前". The server records use every few minutes, so anything newer than 10 minutes is "刚刚". */
export function formatAgo(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, (now - Date.parse(iso)) / 60000);
  if (minutes < 10) return tr("刚刚");
  const ago = new Intl.RelativeTimeFormat(intlLocale(), { numeric: "always" });
  if (minutes < 60) return ago.format(-Math.floor(minutes), "minute");
  if (minutes < 24 * 60) return ago.format(-Math.floor(minutes / 60), "hour");
  const days = Math.floor(minutes / (24 * 60));
  if (days < 14) return ago.format(-days, "day");
  return days < 60 ? ago.format(-Math.floor(days / 7), "week") : ago.format(-Math.floor(days / 30), "month");
}

export function listTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? formatTime(iso) : `${d.getMonth() + 1}/${d.getDate()}`;
}

export type KindCat = "pdf" | "doc" | "sheet" | "slides" | "archive" | "image" | "audio" | "video" | "text" | "other";

export interface Kind {
  cat: KindCat;
  label: string; // short label shown on the file icon: the extension (MP4, PDF, …) when there is one
  name: string; // in words: PDF 文档, 表格, …
  color: string; // the icon's glyph and label
}

export function fileKind(name: string, mime: string | null): Kind {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const m = mime ?? "";
  const label = (fallback: string) => (ext ? ext.slice(0, 4).toUpperCase() : fallback);
  const k = (cat: KindCat, fallback: string, words: string, color: string): Kind => ({ cat, label: label(fallback), name: words, color });
  if (m === "application/pdf" || ext === "pdf") return k("pdf", "PDF", tr("PDF 文档"), "#d0342c");
  if (["doc", "docx", "odt", "rtf", "pages"].includes(ext)) return k("doc", "DOC", tr("Word 文档"), "#2a63c9");
  if (["xls", "xlsx", "csv", "ods", "numbers"].includes(ext)) return k("sheet", "XLS", tr("表格"), "#1d8148");
  if (["ppt", "pptx", "key", "odp"].includes(ext)) return k("slides", "PPT", tr("演示文稿"), "#cf5a14");
  if (["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz"].includes(ext)) return k("archive", "ZIP", tr("压缩包"), "#6b6b70");
  if (m.startsWith("image/") || ["svg", "heic", "tif", "tiff"].includes(ext)) return k("image", "IMG", tr("图片"), "#1f7fb5");
  if (m.startsWith("audio/") || ["mp3", "wav", "m4a", "flac", "ogg", "amr"].includes(ext)) return k("audio", "AUD", tr("音频"), "#c9305f");
  if (m.startsWith("video/") || ["mp4", "mov", "mkv", "avi", "webm"].includes(ext)) return k("video", "VID", tr("视频"), "#6a45d8");
  if (m.startsWith("text/") || ["txt", "md", "json", "py", "ts", "js", "java", "go", "rs", "c", "h", "cpp", "sh", "yaml", "yml", "xml", "html", "css", "sql"].includes(ext))
    return k("text", "TXT", ext === "md" ? "Markdown" : tr("文本"), "#5f5f64");
  return k("other", "FILE", tr("文件"), "#6b6b70");
}

export function uuid(): string {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
