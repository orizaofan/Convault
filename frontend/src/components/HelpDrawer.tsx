import { useLayoutEffect, useRef } from "react";
import { HELP_TOPIC_ORDER, type HelpConfig, type HelpTopicId } from "../help/types";
import { closeHelp, openFullHelp, openHelp, type HelpDrawerState, useHelpDrawer } from "../help/bus";
import { tr } from "../i18n";
import HelpArticle, { useHelpDocs } from "./HelpArticle";
import Icon from "./Icon";
import { spaceHash } from "../api";

const DIRECTORY_GROUPS: { id: "daily" | "system"; topics: HelpTopicId[] }[] = [
  { id: "daily", topics: ["getting-started", "work-items", "sharing"] },
  { id: "system", topics: ["tokens", "mcp", "executor-runner", "steward", "admin"] },
];

function HelpSheet({ drawer, config }: { drawer: HelpDrawerState; config: HelpConfig }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const docs = useHelpDocs();
  const previousTopic = useRef(drawer.topic);
  const doc = drawer.topic === "index" ? null : docs[drawer.topic];
  const manual = new URL(location.href);
  manual.searchParams.delete("help");
  const section = drawer.anchor ? `?section=${encodeURIComponent(drawer.anchor)}` : "";
  manual.hash = spaceHash(doc ? `#/help/${doc.id}${section}` : "#/help");

  useLayoutEffect(() => {
    const box = dialog.current!;
    const opener = document.activeElement;
    box.showModal();
    close.current?.focus({ preventScroll: true });
    return () => {
      box.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    const content = body.current!;
    if (!drawer.anchor) content.scrollTop = 0;
    // Switching views removes the focused button. Announce the new article or
    // restore the directory entry from which the reader opened it.
    if (previousTopic.current !== drawer.topic) {
      if (drawer.topic === "index") {
        content.querySelector<HTMLButtonElement>(`[data-topic="${previousTopic.current}"]`)?.focus();
      } else {
        content.focus({ preventScroll: true });
      }
      previousTopic.current = drawer.topic;
    }
  }, [drawer.topic, drawer.anchor, drawer.nonce]);

  return (
    <dialog
      ref={dialog}
      className="help-drawer"
      aria-modal="true"
      aria-label={tr("使用帮助")}
      onCancel={e => {
        e.preventDefault();
        if (!composing.current) closeHelp();
      }}
      onKeyDown={e => {
        composing.current = e.nativeEvent.isComposing || e.keyCode === 229;
        if (e.key === "Escape") {
          e.stopPropagation(); // Underlying file drawers and editors have their own Escape handlers.
          if (composing.current) return;
          e.preventDefault();
          closeHelp();
        } else if (e.key === "Tab") {
          const controls = [...e.currentTarget.querySelectorAll<HTMLElement>("a[href], button:not(:disabled)")];
          const at = controls.indexOf(document.activeElement as HTMLElement);
          const next = e.shiftKey ? (at <= 0 ? controls.length - 1 : at - 1) : (at + 1) % controls.length;
          e.preventDefault();
          controls[next]?.focus();
        }
      }}
      onClick={e => {
        if (e.target !== e.currentTarget) return;
        const r = e.currentTarget.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeHelp();
      }}
    >
      <div className="help-drawer-head">
        <div className="help-drawer-title">
          {!doc ? (
            <>
              <span className="settings-tab-icon c-blue"><Icon name="book" size={14} /></span>
              <span>{tr("帮助目录")}</span>
            </>
          ) : (
            <button
              type="button"
              className="btn small ghost help-drawer-dir-btn"
              onClick={() => openHelp("index", undefined, { syncUrl: drawer.fromUrl })}
            >
              <Icon name="back" size={15} />
              <span>{tr("帮助目录")}</span>
            </button>
          )}
        </div>
        <div className="help-drawer-actions">
          <a className="btn small ghost" href={manual.href} onClick={e => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            openFullHelp(manual);
          }} title={tr("在帮助中心完整阅读")}>
            {tr("完整阅读")}<Icon name="external" size={13} />
          </a>
          <button ref={close} type="button" className="icon-btn" onClick={closeHelp} aria-label={tr("关闭")} title={tr("关闭")}>
            <Icon name="close" size={17} />
          </button>
        </div>
      </div>
      <div className="help-drawer-body" ref={body} tabIndex={-1} role={doc ? "region" : undefined} aria-label={doc?.title}>
        {!doc ? (
          <nav className="help-drawer-index" aria-label={tr("帮助目录")}>
            {DIRECTORY_GROUPS.map((group) => (
              <section key={group.id} className="help-drawer-group">
                <h2 className="settings-group-title">{group.id === "daily" ? tr("日常使用") : tr("智能体与系统")}</h2>
                <div className="settings-group">
                  {group.topics
                    .filter((id) => HELP_TOPIC_ORDER.includes(id))
                    .map((id) => {
                      const item = docs[id];
                      return (
                        <button
                          key={id}
                          type="button"
                          className="help-dir-row"
                          data-topic={id}
                          onClick={() => openHelp(id, undefined, { syncUrl: drawer.fromUrl })}
                        >
                          <span className={`settings-tab-icon ${item.color}`} aria-hidden="true">
                            <Icon name={item.icon} size={14} />
                          </span>
                          <span className="help-dir-text">
                            <span className="help-dir-title">{item.title}</span>
                            <span className="help-dir-sub">{item.subtitle}</span>
                          </span>
                          <Icon name="chevron" size={15} className="muted" />
                        </button>
                      );
                    })}
                </div>
              </section>
            ))}
          </nav>
        ) : (
          <HelpArticle config={config} doc={doc} anchor={drawer.anchor} scrollNonce={drawer.nonce} compact />
        )}
      </div>
    </dialog>
  );
}

export default function HelpDrawer({ config }: { config: HelpConfig }) {
  const drawer = useHelpDrawer();
  return drawer && <HelpSheet drawer={drawer} config={config} />;
}
