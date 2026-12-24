import { useEffect, useState, useSyncExternalStore } from "react";
import { tr } from "../i18n";

function subscribe(update: () => void) {
  window.addEventListener("online", update);
  window.addEventListener("offline", update);
  return () => {
    window.removeEventListener("online", update);
    window.removeEventListener("offline", update);
  };
}
const offline = () => !navigator.onLine;

// Quick sends already have immediate button feedback. Keep the extra line for slow
// writes and recovery, without re-rendering the whole conversation on each timer.
export default function ComposerFeedback({ sending, saved, hasText, memoryOnly, error, retry }: {
  sending: boolean; saved: number; hasText: boolean; memoryOnly: boolean;
  error: string; retry?: { preview: string; submit: () => void };
}) {
  const disconnected = useSyncExternalStore(subscribe, offline);
  const [waiting, setWaiting] = useState(false);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (!sending) { setWaiting(false); return; }
    const timer = window.setTimeout(() => setWaiting(true), 650);
    return () => clearTimeout(timer);
  }, [sending]);
  useEffect(() => {
    if (!saved) return;
    setShown(saved);
    const timer = window.setTimeout(() => setShown(0), 1800);
    return () => clearTimeout(timer);
  }, [saved]);

  if (!sending && (error || retry)) return (
    <div className="composer-note small delivery-issue" role="alert">
      <span>{error || tr("尚未收到消息回执")}{retry?.preview && <bdi> · {retry.preview}</bdi>}</span>
      {retry && <button type="button" className="link-btn" disabled={disconnected} onClick={retry.submit}>
        {tr("重试原消息")}
      </button>}
    </div>
  );
  const status = sending ? (waiting || disconnected ? tr("等待回执…") : "")
    : hasText && memoryOnly ? tr("本机暂存失败，请勿离开")
    : disconnected ? (hasText ? tr("离线 · 文字已暂存到本机") : tr("当前离线"))
    : shown && !hasText ? tr("已保存") : "";
  return status ? <div className="composer-note muted small" role="status">{status}</div> : null;
}
