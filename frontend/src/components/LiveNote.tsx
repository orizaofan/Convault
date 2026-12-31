import { useEffect, useState } from "react";
import type { WorkSummary } from "../api";
import { tr } from "../i18n";

export function waitingForProgress(w: WorkSummary) {
  const { heartbeat_at, claimed_at } = w.phase ?? {};
  return heartbeat_at && claimed_at && Date.parse(heartbeat_at) > Date.parse(claimed_at)
    ? tr("已收到心跳，等待首条进展")
    : tr("已签收，等待首条进展");
}

// An executor can renew its lease without submitting new text. Let the
// heartbeat update separately, without replaying or announcing the note.
export function LastContact({ at }: { at?: string }) {
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setQuiet(true), 8000);
    return () => clearTimeout(id);
  }, []);
  if (!quiet || !at || !Number.isFinite(Date.parse(at))) return null;
  const time = new Date(at).toTimeString().slice(0, 8);
  return <time className="work-contact" dateTime={at} aria-hidden="true">{tr("最近心跳 {v}", { v: time })}</time>;
}

export default function LiveNote({ text }: { text: string }) {
  return (
    <span className="live-note">
      <bdi key={text} className="live-note-text">{text}</bdi>
      <span aria-hidden="true" className="live-note-dots"><i /><i /><i /></span>
    </span>
  );
}
