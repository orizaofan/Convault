import { useEffect, useState } from "react";
import { FirstSteps } from "./FirstSteps";
import { api, ContinueSection, getActiveSpaceId, spaceHash } from "../api";
import { WelcomeAvatar } from "./Agent";
import Icon from "./Icon";
import { SECTION_LABEL, TaskRow } from "./Sidebar";
import { subscribeEvents } from "../events";
import { tr } from "../i18n";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

function ShortcutHint() {
  return (
    <p className="empty-shortcut">
      {IS_MAC ? (
        <>
          <kbd>⌘</kbd> + <kbd>K</kbd> {tr("快速跳转")}
        </>
      ) : (
        <>
          <kbd>Ctrl</kbd> + <kbd>K</kbd> {tr("快速跳转")}
        </>
      )}
      {" · "}
      <a href={spaceHash("#/help")}>{tr("帮助文档")}</a>
    </p>
  );
}

/** The main area with no conversation open: what to pick up again (需要你回答 / 新结果 / 补充待处理 /
 *  进行中与等待), the same groups as the sidebar's 任务 tab. With nothing open, the welcome page. */
export default function ReturnView({ version, readOnly, onClip }: { version: number; readOnly?: boolean; onClip: () => void }) {
  const [sections, setSections] = useState<ContinueSection[] | null>(null);

  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    let serial = 0;
    const load = async () => {
      const request = ++serial;
      try {
        const r = await api<{ sections: ContinueSection[] }>("GET", "/api/work-items/continue");
        if (live && request === serial) {
          setSections(r.sections);
          setFailed(false);
        }
      } catch {
        if (live && request === serial) setFailed(true);
      }
    };
    load();
    const t = setInterval(() => !document.hidden && load(), 15000);
    const onVisible = () => !document.hidden && load();
    let sseTimer: number | undefined;
    const unsub = subscribeEvents((ev) => {
      if (ev.kind === "work") {
        clearTimeout(sseTimer);
        sseTimer = window.setTimeout(() => load(), 150);
      }
    });
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearInterval(t);
      clearTimeout(sseTimer);
      unsub();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [version, retry]);

  const open = sections?.filter((x) => x.key !== "recent" && x.items.length > 0) ?? [];
  const warning = failed && <p role="alert" className="small">
    {tr("暂时无法更新任务列表。")}{" "}
    <button className="link-btn" onClick={() => { setFailed(false); setRetry(v => v + 1); }}>{tr("重试")}</button>
  </p>;
  if (sections === null && !failed) return <div className="empty-main" role="status" aria-busy="true">{tr("加载中…")}</div>;
  if (open.length === 0) return <Welcome readOnly={readOnly} onClip={onClip} warning={warning} />;
  return (
    <div className="return-view">
      <header className="return-head">
        <h2>{tr("继续工作")}</h2>
        {!readOnly && (
          <div className="return-head-actions">
            <button type="button" className="btn small" onClick={onClip}>
              <Icon name="globe" size={14} /> {tr("剪藏网页")}
            </button>
            <a className="btn primary small" href={spaceHash("#/new")}>
              <Icon name="plus" size={16} /> {tr("新建会话")}
            </a>
          </div>
        )}
      </header>
      {warning}
      {open.map((x) => (
        <section key={x.key} className="return-section" aria-label={SECTION_LABEL[x.key]}>
          <h3>
            {SECTION_LABEL[x.key]}
            <span className="muted"> {x.items.length}</span>
          </h3>
          <div className="return-list">
            {x.items.map((w) => (
              <TaskRow key={w.work_item_id} w={w} active={false} />
            ))}
          </div>
        </section>
      ))}
      <ShortcutHint />
    </div>
  );
}

function Welcome({ readOnly, onClip, warning }: { readOnly?: boolean; onClip: () => void; warning: React.ReactNode }) {
  return (
    <div className="empty-main">
      {warning}
      <div className="empty-welcome">
        <WelcomeAvatar size={68} />
      </div>
      <h2>{readOnly ? tr("选择一个会话") : tr("选择或新建一个会话")}</h2>
      <p className="welcome-sub">{tr("像聊天一样收集文字与文件，供外部智能体协作处理。")}</p>
      <div className="welcome-actions">
        {!readOnly && (
          <a className="btn primary" href={spaceHash("#/new")}>
            <Icon name="plus" size={16} /> {tr("新建会话")}
          </a>
        )}
        {!readOnly && (
          <button type="button" className="btn" onClick={onClip}>
            <Icon name="globe" size={15} /> {tr("剪藏网页")}
          </button>
        )}
        <a className="btn" href={spaceHash("#/library")}>
          <Icon name="folder" size={15} /> {tr("全部文件")}
        </a>
      </div>
      {!getActiveSpaceId() && <FirstSteps onSpace={() => window.dispatchEvent(new Event("convault:new-space"))} />}
      <ShortcutHint />
    </div>
  );
}
