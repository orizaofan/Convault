import { openHelp } from "../help/bus";
import type { HelpTopicId } from "../help/types";
import { tr } from "../i18n";
import Icon from "./Icon";

export default function HelpLink({
  topic,
  anchor,
  label,
  variant = "icon",
}: {
  topic: HelpTopicId;
  anchor?: string;
  label?: string;
  variant?: "icon" | "link";
}) {
  const title = label ?? tr("查看帮助");
  if (variant === "link") {
    return (
      <button
        type="button"
        aria-haspopup="dialog"
        className="help-inline-link"
        onClick={(e) => {
          e.stopPropagation();
          e.currentTarget.focus({ preventScroll: true });
          openHelp(topic, anchor);
        }}
      >
        {title}
      </button>
    );
  }
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      className="help-btn"
      aria-label={title}
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        e.currentTarget.focus({ preventScroll: true });
        openHelp(topic, anchor);
      }}
    >
      <Icon name="help" size={13} />
    </button>
  );
}
