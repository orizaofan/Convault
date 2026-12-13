import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { tr } from "../i18n";

export function useSettingsRead<T>(source: string | (() => Promise<T>)) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const sequence = useRef(0);
  const reload = useCallback(async () => {
    const request = ++sequence.current;
    setError("");
    setLoading(true);
    try {
      const result = await (typeof source === "string" ? api<T>("GET", source) : source());
      if (request === sequence.current) setData(result);
    } catch (err) {
      if (request === sequence.current) setError((err as Error).message);
    } finally {
      if (request === sequence.current) setLoading(false);
    }
  }, [source]);
  useEffect(() => {
    reload();
    // A saved edit can trigger a newer read, and navigating away retires this section entirely.
    return () => { sequence.current++; };
  }, [reload]);
  return { data, setData, error, loading, reload };
}

export function SettingsReadNotice({ label, read }: {
  label: string;
  read: { data: unknown; error: string; loading: boolean; reload: () => void };
}) {
  if (read.error) {
    return (
      <div className="inline-alert" role="alert">
        <span>{read.data === null
          ? tr("无法读取{label}：{error}", { label, error: read.error })
          : tr("{label}刷新失败，显示上次的结果：{error}", { label, error: read.error })}</span>
        <button type="button" className="btn small" onClick={read.reload}>{tr("重试")}</button>
      </div>
    );
  }
  return read.loading ? <p className="muted small" role="status">{tr("正在加载{label}…", { label })}</p> : null;
}
