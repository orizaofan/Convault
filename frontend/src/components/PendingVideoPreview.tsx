import { useEffect, useRef, useState } from "react";
import { tr } from "../i18n";
import Icon from "./Icon";
import { useMobileBack } from "./useMobileBack";
import { usePhone } from "../layout";

/** Allocate a player only for the movie being inspected, even on a multi-file upload. */
export default function PendingVideoPreview({ file }: { file: File }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const phone = usePhone();
  const label = tr("预览待发送视频：{name}", { name: file.name });
  useMobileBack(phone && open, () => dialog.current?.close());
  useEffect(() => {
    const video = player.current;
    if (!open || !video) return;
    const src = URL.createObjectURL(file);
    video.src = src;
    return () => {
      video.pause();
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(src);
    };
  }, [file, open]);
  return (
    <>
      <button type="button" className="icon-btn pending-video" aria-label={label}
        onClick={() => { setFailed(false); setOpen(true); dialog.current?.showModal(); }}>
        <Icon name="play" size={20} />
      </button>
      <dialog className="video-preview" aria-label={label} aria-modal={open || undefined}
        ref={dialog} onClose={() => setOpen(false)}
        onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
        <header>
          <span>{file.name}</span>
          <button type="button" className="icon-btn" aria-label={tr("关闭预览")} onClick={() => dialog.current?.close()}>
            <Icon name="close" size={20} />
          </button>
        </header>
        {open && <video controls playsInline preload="metadata" aria-label={label} hidden={failed}
          ref={player} onError={() => setFailed(true)} />}
        {failed && <p role="status">{tr("本机暂时无法播放，可继续上传原文件。")}</p>}
      </dialog>
    </>
  );
}
