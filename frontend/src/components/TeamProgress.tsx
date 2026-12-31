import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { WorkSummary } from "../api";
import { colorSource, colorFor, presetColor, useAppearance } from "../characters/Character";
import { TeamLooks } from "../characters/ensemble";
import { tr } from "../i18n";
import Icon from "./Icon";
import LiveNote, { waitingForProgress } from "./LiveNote";
import { liveProgress } from "./WorkPanel";

// Keep the wider tablet layout, including on an iPad mini in portrait.
const narrow = window.matchMedia("(max-width: 650px), (pointer: coarse) and (max-height: 500px)");
function subscribe(update: () => void) {
  narrow.addEventListener("change", update);
  return () => narrow.removeEventListener("change", update);
}
export function useCompactTeam() {
  return useSyncExternalStore(subscribe, () => narrow.matches);
}

function ProgressLine({ item }: { item: WorkSummary }) {
  const looks = useContext(TeamLooks);
  const prefs = useAppearance();
  const id = item.executor?.token_id;
  const finish = id && looks.get(id);
  const background = id && (finish && colorSource("agent", id, prefs) === "auto"
    ? presetColor(finish) : colorFor("agent", id, prefs));
  return <>
    <i className="team-dot" aria-hidden="true" style={{ background }} />
    <bdi className="team-name">{item.executor?.name || item.title}</bdi>
    <LiveNote text={liveProgress(item) || waitingForProgress(item)} />
  </>;
}

export default function TeamProgress({ items, onOpen }: {
  items: WorkSummary[];
  onOpen: (id: string, opener: HTMLElement) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const multiple = items.length > 1;
  const open = expanded && multiple;
  // Only scroll on an explicit expansion. Incoming updates must not steal the reading position.
  useLayoutEffect(() => {
    if (!multiple) setExpanded(false);
    if (open) toggle.current?.scrollIntoView({ block: "nearest" });
  }, [open, multiple]);

  // The conversation is newest first. Keep expanded rows in seat order even as updates arrive.
  const latest = items.find(w => liveProgress(w)) ?? items[0];
  return (
    <div className="team-progress">
      {open && <div className="team-progress-list">
        {[...items].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.work_item_id.localeCompare(b.work_item_id))
          .map(w => (
            <button type="button" key={w.work_item_id} onClick={e => onOpen(w.work_item_id, e.currentTarget)}>
              <ProgressLine item={w} />
            </button>
          ))}
      </div>}
      <button type="button" className="team-progress-toggle" ref={toggle}
        aria-expanded={multiple ? open : undefined}
        onClick={e => multiple ? setExpanded(!open) : onOpen(latest.work_item_id, e.currentTarget)}>
        {open ? tr("收起") : <span className="team-latest" aria-live="polite" aria-atomic="true">
          <ProgressLine item={latest} />
        </span>}
        {multiple && <span className="team-count">
          <span className="sr-only">{tr("任务进展")}</span>{items.length}
          <Icon name="chevronDown" size={16} />
        </span>}
      </button>
    </div>
  );
}
