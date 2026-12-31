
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

export type KindCat = "pdf" | "doc" | "sheet" | "slides" | "archive" | "image" | "audio" | "video" | "web" | "code" | "text" | "other";

export interface Kind {
  cat: KindCat;
  name: string;
}

export function fileKind(name: string, mime: string | null): Kind {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const m = mime?.split(";")[0].trim().toLowerCase() ?? "";
  if (m === "application/pdf" || ext === "pdf") return { cat: "pdf", name: tr("PDF 文档") };
  if (["doc", "docx", "odt", "rtf", "pages"].includes(ext)) return { cat: "doc", name: tr("Word 文档") };
  if (["xls", "xlsx", "csv", "ods", "numbers"].includes(ext) || m === "text/csv") return { cat: "sheet", name: tr("表格") };
  if (["ppt", "pptx", "key", "odp"].includes(ext)) return { cat: "slides", name: tr("演示文稿") };
  if (["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz"].includes(ext) || m === "application/zip") return { cat: "archive", name: tr("压缩包") };
  if (m.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "heic", "heif", "tif", "tiff"].includes(ext)) return { cat: "image", name: tr("图片") };
  if (m.startsWith("audio/") || ["mp3", "wav", "m4a", "flac", "ogg", "amr"].includes(ext)) return { cat: "audio", name: tr("音频") };
  if (m.startsWith("video/") || ["mp4", "mov", "mkv", "avi", "webm"].includes(ext)) return { cat: "video", name: tr("视频") };
  if (["html", "htm", "xhtml"].includes(ext) || m === "text/html" || m === "application/xhtml+xml") return { cat: "web", name: "HTML" };
  if (["json", "py", "ts", "js", "tsx", "jsx", "mjs", "java", "go", "rs", "c", "h", "cpp", "sh", "yaml", "yml", "xml", "css", "sql"].includes(ext)
    || ["application/json", "application/xml", "application/javascript", "text/javascript", "text/css"].includes(m)) return { cat: "code", name: tr("文本") };
  if (m.startsWith("text/") || ["txt", "md"].includes(ext)) return { cat: "text", name: ext === "md" ? "Markdown" : tr("文本") };
  return { cat: "other", name: tr("文件") };
}

export function uuid(): string {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
