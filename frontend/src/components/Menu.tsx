import { KeyboardEvent, ReactNode, RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { tr } from "../i18n";
import Icon, { type IconName } from "./Icon";
import { usePhoneSwipe } from "../usePhoneSwipe";
import { useMobileBack } from "./useMobileBack";

export interface MenuItem {
  label: string;
  /** Stable message action for the optional iPhone layout. Labels remain presentation only. */
  phoneAction?: string;
  icon?: IconName;
  onSelect: () => void;
  danger?: boolean; // shown last, after a divider, in the danger colour
  disabled?: boolean;
  separatorBefore?: boolean; // a divider above this item (e.g. 退出登录 after the links)
  tile?: string; // grouped menus: a shortcut on the sheet's top row, under this shorter label
  ariaLabel?: string; // when the visible label alone is not enough (e.g. a language named in itself)
}

/** Items that belong together in a grouped menu. A block left empty by permissions leaves no gap. */
export const menuBlock = (items: MenuItem[]): MenuItem[] =>
  items.map((it, i) => (i ? it : { ...it, separatorBefore: true }));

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
  phoneMenu,
  sheet = false,
  grouped = false,
}: {
  label: string; // the button's accessible name, e.g. "会话操作"
  items: MenuItem[];
  children: ReactNode; // the button's content (an icon, or icon and text)
  className?: string;
  align?: "start" | "end";
  placement?: "below" | "above"; // above: for a trigger at the bottom of the screen
  triggerClassName?: string;
  triggerRef?: RefObject<HTMLButtonElement>;
  phoneMenu?: "message" | "account";
  sheet?: boolean;
  grouped?: boolean; // leading icons, one block per separatorBefore, danger in its own block
}) {
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const ownRef = useRef<HTMLButtonElement>(null);
  const btn = triggerRef ?? ownRef;
  const menu = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);

  function dismiss() {
    setOpen(false);
    btn.current?.focus({ preventScroll: true });
  }
  useMobileBack(open && sheet, dismiss, true);
  const pull = usePhoneSwipe(label, open && sheet ? {
    direction: "down", threshold: 64, travel: 108,
    accept: el => el === layer.current || el.matches(".menu-grip"),
    commit: dismiss,
  } : null);

  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    // The trigger can scroll behind its own panel header/footer while still inside the viewport.
    const visibility = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) setOpen(false);
    });
    visibility.observe(btn.current);
    return () => visibility.disconnect();
  }, [open, btn]);

  useLayoutEffect(() => {
    const anchor = btn.current;
    const popup = menu.current;
    const boundary = layer.current;
    if (!open || sheet || !anchor || !popup || !boundary) return;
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
      // A long desktop menu can fit beside the toolbar even when neither
      // vertical gap is tall enough. Leave the toolbar itself clickable.
      if (height > Math.max(above, below)) {
        const toolbar = anchor.closest(".msg-actions")?.getBoundingClientRect();
        if (toolbar) {
          const width = popup.offsetWidth;
          const right = toolbar.right + 6;
          const left = toolbar.left - width - 6;
          if (left >= bounds.left || right + width <= bounds.right) {
            style.maxHeight = `${bounds.height}px`;
            style.left = `${(left >= bounds.left ? left : right) - bounds.left}px`;
            style.top = `${Math.max(0, Math.min(trigger.top - bounds.top, bounds.height - height))}px`;
            return;
          }
        }
      }
      style.maxHeight = `${Math.min(bounds.height, useAbove ? above : below)}px`;
      const size = popup.getBoundingClientRect();
      const left = (align === "start" ? trigger.left : trigger.right - size.width) - bounds.left;
      const top = (useAbove ? trigger.top - size.height - 6 : trigger.bottom + 6) - bounds.top;
      style.left = `${Math.max(0, Math.min(left, bounds.width - size.width))}px`;
      style.top = `${Math.max(0, Math.min(top, bounds.height - size.height))}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(boundary);
    observer.observe(anchor);
    document.addEventListener("scroll", position, true);
    return () => {
      observer.disconnect();
      document.removeEventListener("scroll", position, true);
    };
  }, [open, btn, align, placement, sheet]);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    if (sheet) return; // Dismiss on backdrop click, after the tap has finished.
    const away = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open, btn, sheet]);

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    const list = [...(menu.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      dismiss();
    } else if (e.key === "Tab") {
      if (!sheet) return dismiss();
      // Keep keyboard navigation on the sheet, including its separate Cancel button.
      e.preventDefault();
      const controls = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const current = controls.indexOf(document.activeElement as HTMLButtonElement);
      controls[(current + (e.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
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
  const groups: MenuItem[][] = [];
  if (grouped) {
    for (const it of safe) {
      if (!groups.length || it.separatorBefore) groups.push([]);
      groups[groups.length - 1].push(it);
    }
    if (danger.length) groups.push(danger);
  }
  const render = (it: MenuItem) => [
    !grouped && it.separatorBefore && <div key={`sep-${it.label}`} className="menu-sep" role="separator" />,
    <button
      key={it.label}
      role="menuitem"
      data-phone-action={it.phoneAction}
      data-danger={it.danger || undefined}
      className={it.danger ? "danger" : ""}
      aria-label={it.ariaLabel ?? (sheet && it.tile ? it.label : undefined)}
      disabled={it.disabled}
      onClick={() => {
        dismiss(); // the action may move focus on (an editor, a dialog)
        it.onSelect();
      }}
    >
      {grouped ? <>
        {it.icon && <Icon name={it.icon} size={sheet ? 18 : 16} className="menu-item-icon" />}
        <span>{(sheet && it.tile) || it.label}</span>
      </> : <>{it.label}{it.icon && <Icon name={it.icon} size={16} className="menu-item-icon" />}</>}
    </button>,
  ];
  return (
    <span className={`menu-wrap ${className}`}>
      <button
        ref={btn}
        type="button"
        className={triggerClassName}
        onClick={() => setOpen((v) => !v)}
        data-phone-action={phoneMenu}
        aria-controls={open ? menuId : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
      >
        {children}
      </button>
      {open && createPortal(
        <div className={sheet ? "menu-layer menu-sheet" : "menu-layer"} ref={layer}
          onTouchStart={pull}
          data-phone-part={sheet && phoneMenu === "message" ? "message-sheet" : undefined}
          role={sheet ? "dialog" : undefined}
          aria-modal={sheet || undefined}
          aria-label={sheet ? label : undefined}
          onKeyDown={onKey}
          onClick={(event) => {
            if (sheet && event.target === event.currentTarget) {
              event.stopPropagation();
              dismiss();
            }
          }}>
          <div key={sheet ? "sheet" : "popup"} className={grouped ? "menu menu-grouped" : "menu"} role="menu" id={menuId} data-phone-menu={phoneMenu === "message" ? "1" : undefined} aria-label={label} ref={menu}>
            {sheet && <span className="menu-grip" aria-hidden />}
            {grouped ? groups.map(group => (
              <div key={group[0].label} role="group" className={`menu-group${group.every(it => it.tile) ? " menu-tiles" : ""}`}>
                {group.map(render)}
              </div>
            )) : <>
              {safe.map(render)}
              {safe.length > 0 && danger.length > 0 && <div className="menu-sep" role="separator" />}
              {danger.map(render)}
            </>}
          </div>
          {sheet && <button type="button" className="menu-cancel" data-phone-action="cancel" onClick={dismiss}>{tr("取消")}</button>}
        </div>,
        document.getElementById("root")!,
      )}
    </span>
  );
}
