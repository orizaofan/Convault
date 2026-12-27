import { useRef } from "react";
import { TaskPages, useContinueTasks } from "./ContinueTasks";
import { FirstSteps } from "./FirstSteps";
import { getActiveSpaceId, spaceHash } from "../api";
import { WelcomeAvatar } from "./Agent";
import Icon from "./Icon";
import ListMotion from "./ListMotion";
import { SECTION_LABEL, TaskRow, taskSignature } from "./Sidebar";
import TaskSection from "./TaskSection";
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
export default function ReturnView({ readOnly, onClip }: { readOnly?: boolean; onClip: () => void }) {
  const { sections, failed, refresh } = useContinueTasks();
  const list = useRef<HTMLDivElement>(null);
  const open = sections?.filter((x) => x.key !== "recent" && x.items.length > 0) ?? [];
  const warning = failed && <p role="alert" className="small">
    {tr("暂时无法更新任务列表。")}{" "}
    <button className="link-btn" onClick={refresh}>{tr("重试")}</button>
  </p>;
  if (sections === null && !failed) return <div className="empty-main" role="status" aria-busy="true">{tr("加载中…")}</div>;
  if (open.length === 0) return <Welcome readOnly={readOnly} onClip={onClip} warning={warning} />;
  return (
    <div className="return-view" ref={list}>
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
      <ListMotion container={list} signature={taskSignature(open)}>{open.map((x) => (
        <TaskSection key={x.key} section={x} place="home" label={SECTION_LABEL[x.key]} heading="h3">
          {x.items.map((w) => (
            <TaskRow key={w.work_item_id} w={w} active={false} />
          ))}
          <TaskPages section={x} />
        </TaskSection>
      ))}</ListMotion>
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
