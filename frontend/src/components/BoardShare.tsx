import { useLayoutEffect, useRef, useState } from "react";
import { exportToBlob } from "@excalidraw/excalidraw";
import { api, getActiveSpaceId, receiptUnknown, uploadFile, type Message, type UploadHandle } from "../api";
import { tr } from "../i18n";
import { useSingleAction } from "../useActionCooldown";
import { uuid } from "../format";
import type { BoardSync } from "./boardSync";

export type Selection = NonNullable<ReturnType<BoardSync["capture"]>>;

export default function BoardShare({ cid, selection, ready, stale, close, sent }: {
  cid: string; selection: Selection; ready: boolean; stale: boolean; close: () => void; sent: (message: Message) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const upload = useRef<UploadHandle>();
  const attachment = useRef<string>();
  const [key] = useState(uuid);
  const [spaceId] = useState(getActiveSpaceId);
  const [preview, setPreview] = useState<{ file: File; src: string }>();
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const { version, revisions, elements } = selection;

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    let active = true;
    let src: string | undefined;
    void exportToBlob({
      elements, files: null, mimeType: "image/png", exportPadding: 24,
      appState: { exportBackground: true, viewBackgroundColor: "#ffffff", exportWithDarkMode: false, exportEmbedScene: false },
      getDimensions(w: number, h: number) {
        const scale = Math.min(2, 1920 / Math.max(w, h));
        return { width: Math.max(1, Math.ceil(w * scale)), height: Math.max(1, Math.ceil(h * scale)), scale };
      },
    }).then((blob: Blob) => {
      if (!active) return;
      src = URL.createObjectURL(blob);
      setPreview({ file: new File([blob], "board-v" + version + ".png", { type: "image/png" }), src });
    }).catch(() => { if (active) setError(tr("无法生成图片，请缩小选区后重试。")); });
    return () => {
      active = false;
      el.close();
      upload.current?.abort();
      if (src) URL.revokeObjectURL(src);
    };
  }, [elements, version]);

  // A lost reply may already represent a successful post. Permit an exact retry even
  // after another editor has since moved a shape. The server checks the receipt first.
  const changed = stale && !uncertain;
  const share = useSingleAction(async () => {
    if (!preview || sending || !ready || changed || !navigator.onLine || getActiveSpaceId() !== spaceId) return;
    setSending(true);
    setError("");
    try {
      if (!attachment.current) {
        const handle = upload.current = uploadFile(cid, preview.file, () => {});
        attachment.current = (await handle.promise).id;
        upload.current = undefined;
      }
      if (!dialog.current?.open || !navigator.onLine || getActiveSpaceId() !== spaceId) return;
      const message = await api<Message>("POST", "/api/conversations/" + cid + "/messages", {
        client_message_id: key, text: note.trim(), attachment_ids: [attachment.current],
        board_snapshot: { version, revisions },
      }, { spaceId, timeoutMs: 20000 });
      if (message?.client_message_id !== key || message.conversation_id !== cid || message.board_snapshot?.version !== version) {
        setUncertain(true);
        setError(tr("尚未收到消息回执"));
        return;
      }
      if (dialog.current?.open) sent(message);
    } catch (e) {
      if (attachment.current && receiptUnknown(e)) {
        setUncertain(true);
        setError(tr("尚未收到消息回执"));
      } else setError((e as Error).message);
    } finally { setSending(false); }
  });

  return <dialog ref={dialog} className="dialog board-dialog board-share" aria-labelledby="board-preview-title"
    onCancel={e => { e.preventDefault(); if (!sending) close(); }} onKeyDown={e => e.stopPropagation()}>
    <form onSubmit={e => { e.preventDefault(); void share(); }}>
      <h2 id="board-preview-title">{tr("发送选区到对话")}</h2>
      <div className="dialog-body">
        {preview && <img alt={tr("白板选区")} src={preview.src} />}
        <p className="muted small">{tr("白板快照")} · v{version}</p>
        <input aria-label={tr("补充说明（选填）")} placeholder={tr("补充说明（选填）")} maxLength={500}
          value={note} disabled={sending || uncertain} onChange={e => setNote(e.target.value)} />
        {changed && <p role="alert" className="error-text">{tr("选区已变化，请取消后重新选择。")}</p>}
        {!changed && !ready && <p role="status">{tr("请等待白板同步后再发送。")}</p>}
        {!changed && error && <p role="alert" className="error-text">{error}</p>}
      </div>
      <div className="dialog-actions">
        <button type="button" className="btn" disabled={sending} onClick={close}>{tr("取消")}</button>
        <button type="submit" className="btn primary" disabled={!ready || !preview || sending || changed}>
          {sending ? tr("发送中…") : uncertain ? tr("重试") : tr("发送")}
        </button>
      </div>
    </form>
  </dialog>;
}
