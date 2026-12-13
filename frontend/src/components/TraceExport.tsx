import { useEffect, useRef, useState } from "react";
import { url } from "../api";
import { tr } from "../i18n";
import { useSingleAction } from "../useActionCooldown";
import Icon from "./Icon";

export default function TraceExport({ query, disabled }: { query: string; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const download = useSingleAction(async (format: "csv" | "jsonl") => {
    if (disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(url(`/api/ops/traces/export?${query}&format=${format}`), {
        cache: "no-store", signal: controller.signal,
      });
      const expected = format === "csv" ? "text/csv" : "application/x-ndjson";
      if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== expected) {
        throw new Error(String(response.status));
      }
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `convault-traces-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "")}Z.${format}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    } catch {
      if (!controller.signal.aborted) setError(tr("日志导出失败，请检查权限或刷新后重试。"));
    } finally {
      setBusy(false);
    }
  });

  return (
    <>
      <button className="btn small" type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        disabled={!open && disabled}>
        <Icon name="download" size={15} />{tr("导出日志")}
      </button>
      {open && <div className="trace-export" role="group" aria-label={tr("导出日志")}>
        <span className="small muted">{tr("按当前筛选导出最近 14 天内最多 20,000 条记录，仅包含诊断字段和关联 ID。")}</span>
        <div className="row">
          <button className="btn small" type="button" disabled={disabled || busy} onClick={() => download("csv")}>{tr("下载 CSV")}</button>
          <button className="btn small" type="button" disabled={disabled || busy} onClick={() => download("jsonl")}>{tr("下载 JSONL")}</button>
        </div>
        {busy && <span className="small muted" role="status">{tr("正在导出…")}</span>}
        {error && <span className="small error-text" role="alert">{error}</span>}
      </div>}
    </>
  );
}
