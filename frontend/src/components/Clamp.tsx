import { ReactNode, useLayoutEffect, useRef, useState } from "react";
import { tr } from "../i18n";

function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return (document.scrollingElement as HTMLElement) ?? document.documentElement;
}

/** Long text as a few lines with 展开全文 / 收起. The text itself is never shortened or changed.
 *  Expanding grows downwards; collapsing keeps the toggle where it was, so the reader keeps their place. */
export default function Clamp({
  text,
  lines = 4,
  className = "",
  renderOpen,
  renderClosed,
}: {
  text: string;
  lines?: number;
  className?: string;
  renderOpen?: () => ReactNode;
  renderClosed?: () => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const anchor = useRef<{ top: number; scroller: HTMLElement } | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (el && !open) setOverflows(el.scrollHeight > el.clientHeight + 2);
  }, [text, open, lines]);

  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    if (!a || !btn.current) return;
    const delta = btn.current.getBoundingClientRect().top - a.top;
    if (delta) a.scroller.scrollTop += delta;
  }, [open]);

  function toggle() {
    // Expanding grows the text downwards from where the reader is. Collapsing keeps the 收起 button
    // where it was, instead of leaving the reader further down the conversation.
    if (open && btn.current) anchor.current = { top: btn.current.getBoundingClientRect().top, scroller: scrollParent(btn.current) };
    setOpen((o) => !o);
  }

  return (
    <div className={`clamp-wrap ${className}`}>
      <div ref={box} className={`clamp${open ? "" : " closed"}`} style={{ ["--lines" as string]: lines }}>
        {open ? (renderOpen ? renderOpen() : text) : renderClosed ? renderClosed() : text}
      </div>
      {(overflows || open) && (
        <button ref={btn} type="button" className="link-btn small clamp-toggle" onClick={toggle} aria-expanded={open}>
          {open ? tr("收起") : tr("展开全文")}
        </button>
      )}
    </div>
  );
}
