import { KeyboardEvent, ReactNode, RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Icon, { type IconName } from "./Icon";

export interface MenuItem {
  label: string;
  icon?: IconName;
  onSelect: () => void;
  danger?: boolean; // shown last, after a divider, in the danger colour
  disabled?: boolean;
  separatorBefore?: boolean; // a divider above this item (e.g. 退出登录 after the links)
  ariaLabel?: string; // when the visible label alone is not enough (e.g. a language named in itself)
}

/** A button that opens a small menu of secondary actions. Arrow keys move between items, Escape
 *  (or Tab) closes it and focus returns to the button; a click elsewhere closes it too. */
export default function Menu({
  label,
  items,
  children,
  className = "",
  align = "end",
  placement = "below",
  triggerClassName = "icon-btn menu-btn",
  triggerRef,
}: {
  label: string; // the button's accessible name, e.g. "会话操作"
  items: MenuItem[];
  children: ReactNode; // the button's content (an icon, or icon and text)
  className?: string;
  align?: "start" | "end";
  placement?: "below" | "above"; // above: for a trigger at the bottom of the screen
  triggerClassName?: string;
  triggerRef?: RefObject<HTMLButtonElement>;
}) {
  const [open, setOpen] = useState(false);
  const ownRef = useRef<HTMLButtonElement>(null);
  const btn = triggerRef ?? ownRef;
  const menu = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const anchor = btn.current;
    const popup = menu.current;
    const boundary = layer.current;
    if (!open || !anchor || !popup || !boundary) return;
    const position = () => {
      const bounds = boundary.getBoundingClientRect();
      const trigger = anchor.getBoundingClientRect();
      if (trigger.bottom <= bounds.top || trigger.top >= bounds.bottom) {
        setOpen(false);
        return;
      }
      const above = Math.max(0, trigger.top - bounds.top - 6);
      const below = Math.max(0, bounds.bottom - trigger.bottom - 6);
      const style = popup.style;
      style.minWidth = `${Math.min(bounds.width, Math.max(180, trigger.width))}px`;
      const height = popup.scrollHeight;
      const useAbove = placement === "above" ? height <= above || above >= below : height > below && above > below;
      style.maxHeight = `${Math.min(bounds.height, useAbove ? above : below)}px`;
      const size = popup.getBoundingClientRect();
      const left = (align === "start" ? trigger.left : trigger.right - size.width) - bounds.left;
      const top = (useAbove ? trigger.top - size.height - 6 : trigger.bottom + 6) - bounds.top;
      style.left = `${Math.max(0, Math.min(left, bounds.width - size.width))}px`;
      style.top = `${Math.max(0, Math.min(top, bounds.height - size.height))}px`;
    };
    position();
    // The trigger can scroll behind its own panel header/footer while still inside the viewport.
    const visibility = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) setOpen(false);
    });
    visibility.observe(anchor);
    const observer = new ResizeObserver(position);
    observer.observe(boundary);
    observer.observe(anchor);
    document.addEventListener("scroll", position, true);
    return () => {
      observer.disconnect();
      visibility.disconnect();
      document.removeEventListener("scroll", position, true);
    };
  }, [open, btn, align, placement]);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    const away = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open, btn]);

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    const list = [...(menu.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      btn.current?.focus({ preventScroll: true });
    } else if (e.key === "Tab") {
      setOpen(false);
      btn.current?.focus({ preventScroll: true });
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      list[(i + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      list[e.key === "Home" ? 0 : list.length - 1]?.focus();
    }
  }

  const safe = items.filter((it) => !it.danger);
  const danger = items.filter((it) => it.danger);
  const render = (it: MenuItem) => [
    it.separatorBefore && <div key={`sep-${it.label}`} className="menu-sep" role="separator" />,
    <button
      key={it.label}
      role="menuitem"
      className={it.danger ? "danger" : ""}
      aria-label={it.ariaLabel}
      disabled={it.disabled}
      onClick={() => {
        setOpen(false);
        btn.current?.focus({ preventScroll: true }); // the action may move focus on (an editor, a dialog)
        it.onSelect();
      }}
    >
      {it.label}{it.icon && <Icon name={it.icon} size={16} className="menu-item-icon" />}
    </button>,
  ];
  return (
    <span className={`menu-wrap ${className}`}>
      <button
        ref={btn}
        type="button"
        className={triggerClassName}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
      >
        {children}
      </button>
      {open && createPortal(
        <div className="menu-layer" ref={layer}>
          <div className="menu" role="menu" aria-label={label} ref={menu} onKeyDown={onKey}>
            {safe.map(render)}
            {safe.length > 0 && danger.length > 0 && <div className="menu-sep" role="separator" />}
            {danger.map(render)}
          </div>
        </div>,
        document.getElementById("root")!,
      )}
    </span>
  );
}
