import { useEffect } from "react";
import { openHelp, resolveHelpParam, syncHelpFromUrl, type LegacyHelpTopic } from "../help/bus";
import { tk, tr } from "../i18n";
import Icon from "./Icon";

const TOPIC_TITLES: Record<LegacyHelpTopic, string> = {
  conversations: tk("会话"),
  search: tk("搜索"),
  files: tk("文件与内容索引"),
  tasks: tk("任务"),
  sharing: tk("分享与导出"),
  agents: tk("智能体与令牌"),
  steward: tk("管家"),
  schedules: tk("定时任务"),
  settings: tk("设置"),
};

export function openFeatureHelp(page: LegacyHelpTopic | "index" = "index") {
  const { topic, anchor } = resolveHelpParam(page);
  openHelp(topic, anchor, { syncUrl: true });
}

export function HelpButton({ topic }: { topic?: LegacyHelpTopic }) {
  const label = topic ? tr("{topic} · 使用帮助", { topic: tr(TOPIC_TITLES[topic]) }) : tr("使用帮助");
  return (
    <button
      type="button"
      className="help-btn"
      title={label}
      aria-label={label}
      aria-haspopup="dialog"
      onClick={(e) => {
        e.stopPropagation();
        e.currentTarget.focus({ preventScroll: true });
        openFeatureHelp(topic);
      }}
    >
      <Icon name="help" size={13} />
    </button>
  );
}

/** Syncs direct ?help=... URLs and browser back/forward into the unified HelpDrawer. */
export function FeatureHelpHost() {
  useEffect(() => {
    syncHelpFromUrl();
    window.addEventListener("popstate", syncHelpFromUrl);
    return () => window.removeEventListener("popstate", syncHelpFromUrl);
  }, []);
  return null;
}
