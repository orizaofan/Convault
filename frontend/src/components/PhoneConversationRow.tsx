import { type ReactNode, useEffect, useRef } from "react";
import { spaceHash } from "../api";
import { tr } from "../i18n";
import { usePhoneSwipe } from "../usePhoneSwipe";
import Icon from "./Icon";

type Props = {
  id: string;
  title: string;
  open: boolean;
  reveal: (id: string | null) => void;
  children: ReactNode;
};

// Only the revealed row listens for outside taps. The regular conversation
// link stays intact, including long-press and open-in-new-tab behavior.
export default function PhoneConversationRow({ id, title, open, reveal, children }: Props) {
  const row = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const swipe = usePhoneSwipe(id, {
    direction: open ? "right" : "left",
    threshold: 48, travel: 128,
    commit: () => reveal(open ? null : id),
  });
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!row.current?.contains(e.target as Node)) reveal(null); };
    const dismiss = () => reveal(null);
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("focusin", away);
    window.addEventListener("hashchange", dismiss);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("focusin", away);
      window.removeEventListener("hashchange", dismiss);
    };
  }, [open, reveal]);

  return (
    <div ref={row} className="phone-row" data-phone-row="" data-open={open || undefined} onTouchStart={swipe}
      onKeyDown={e => {
        if (open && e.key === "Escape") {
          e.preventDefault();
          reveal(null);
          toggle.current?.focus({ preventScroll: true });
        }
      }}>
      <div className="phone-row-front" onClickCapture={e => {
        if (!open || toggle.current?.contains(e.target as Node)) return;
        e.preventDefault();
        e.stopPropagation();
        reveal(null);
      }}>
        {children}
        <button ref={toggle} type="button" className="phone-row-toggle"
          aria-expanded={open} aria-label={tr("会话快捷操作：{title}", { title })}
          onClick={() => reveal(open ? null : id)}>
          <Icon name={open ? "close" : "more"} size={17} />
        </button>
      </div>
      <div className="phone-row-tools" aria-hidden={!open} onClick={() => reveal(null)}>
        <a tabIndex={open ? 0 : -1} href={spaceHash(`#/search?c=${encodeURIComponent(id)}`)} aria-label={tr("在此会话中搜索")}>
          <Icon name="search" size={19} />{tr("搜索")}
        </a>
        <a tabIndex={open ? 0 : -1} href={spaceHash(`#/c/${id}/files`)} aria-label={tr("会话文件")}>
          <Icon name="folder" size={19} />{tr("文件")}
        </a>
      </div>
    </div>
  );
}
