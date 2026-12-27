import { useContext, ReactNode, type TouchEvent as ReactTouch, useLayoutEffect, useRef } from "react";
import { usePhoneSwipe } from "../usePhoneSwipe";
import { RouteVisible, usePhone } from "../layout";

const PANEL_OVERLAY = '[aria-modal="true"]:not(.side-panel), dialog[open], .menu-layer, .dialog-backdrop';
const PANEL_EDITOR = "textarea, [contenteditable='true'], .schedule-form, .work-actions, .work-switch, .revision-request, [data-panel-editing='true']";

function hasActiveEditor(pane: HTMLElement | null): boolean {
  if (!pane) return false;
  if (pane.querySelector(PANEL_EDITOR)) return true;
  for (const form of pane.querySelectorAll("form")) {
    if (!form.classList.contains("org-row")) return true;
  }
  return false;
}

/** The same inspector is a modeless pane on desktop and a full-screen dialog on phones. */
export default function ConversationPanel({ label, className = "", phonePart, notice, children, onSwipeClose, onEdgeBack }: {
  label: string;
  className?: string;
  phonePart?: "tasks";
  notice?: ReactNode;
  children: ReactNode;
  onSwipeClose?: () => void;
  onEdgeBack?: () => void;
}) {
  const routeVisible = useContext(RouteVisible);
  const phone = usePhone();
  const ref = useRef<HTMLElement>(null);
  const edgeAction = onEdgeBack ?? onSwipeClose;
  const down = usePhoneSwipe(label + ":down", phone && routeVisible && onSwipeClose ? {
    direction: "down", threshold: 72, travel: 120,
    // A schedule editor can also appear inside the task list.
    accept: el => !!el.closest(".panel-head") && !el.closest("button, input, a, select, textarea") &&
      !hasActiveEditor(ref.current) &&
      !document.querySelector(PANEL_OVERLAY),
    commit: onSwipeClose,
  } : null);
  const edgeBack = usePhoneSwipe(`${label}:edge:${onEdgeBack ? "back" : "close"}`, phone && routeVisible && edgeAction ? {
    direction: "right", edge: "left", threshold: 64, travel: 220,
    accept: el => !el.closest("input, textarea, select, [contenteditable='true'], pre, table") &&
      !hasActiveEditor(ref.current) &&
      !document.querySelector(PANEL_OVERLAY),
    commit: edgeAction,
  } : null);
  const onTouchStart = down || edgeBack ? (e: ReactTouch<HTMLElement>) => {
    edgeBack?.(e);
    down?.(e);
  } : undefined;
  useLayoutEffect(() => {
    if (!routeVisible) return;
    const pane = ref.current!;
    // Previews and confirmations open above the pane. Menus render in a portal outside it.
    const covered = () => document.querySelector(PANEL_OVERLAY);
    const enter = () => {
      if (!covered() && !pane.contains(document.activeElement)) pane.focus({ preventScroll: true });
    };
    enter();
    if (!phone) return;
    const tab = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.defaultPrevented || covered()) return;
      const controls = [...pane.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, summary, [tabindex]")]
        .filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0));
      const index = controls.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? (index <= 0 ? controls.length - 1 : index - 1) : (index + 1) % controls.length;
      e.preventDefault();
      (controls[next] ?? pane).focus();
    };
    document.addEventListener("focusin", enter);
    document.addEventListener("keydown", tab);
    return () => {
      document.removeEventListener("focusin", enter);
      document.removeEventListener("keydown", tab);
    };
  }, [phone, routeVisible]);

  return (
    <aside ref={ref} data-phone-part={phonePart} onTouchStart={onTouchStart} data-pull-close={down ? "true" : undefined} data-edge-back={edgeBack ? "true" : undefined} tabIndex={-1} role={phone ? "dialog" : undefined} aria-modal={phone || undefined} className={`side-panel ${className}`} aria-label={label}>
      {children}
      {notice && <div className="panel-notice">{notice}</div>}
    </aside>
  );
}
