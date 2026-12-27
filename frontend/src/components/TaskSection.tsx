import { ReactNode, useId, useState } from "react";
import type { ContinueSection } from "../api";
import { scopedPrefix } from "../storageScope";
import Icon from "./Icon";

/** One group of tasks under a heading that folds it. The count stays in view, so a folded group still
 *  says how much it holds. Each place remembers its own folds. */
export default function TaskSection({ section, place, label, heading: Heading, children }: {
  section: ContinueSection; place: "home" | "sidebar"; label: string; heading: "h3" | "h4"; children: ReactNode;
}) {
  const key = scopedPrefix("convault.folded-tasks.") + place + "." + section.key;
  const [folded, setFolded] = useState(() => {
    try { return localStorage.getItem(key) === "1"; } catch { return false; }
  });
  const body = useId();
  const toggle = () => {
    try {
      if (folded) localStorage.removeItem(key);
      else localStorage.setItem(key, "1");
    } catch { /* Storage unavailable: the fold lasts for this view. */ }
    setFolded(!folded);
  };
  return (
    <section className={place === "home" ? "return-section" : "work-section"} data-section={section.key} aria-label={label}>
      <Heading className="task-section-head">
        <button type="button" aria-expanded={!folded} aria-controls={body} onClick={toggle}>
          {label}
          <span className="task-section-count"> · {section.total ?? section.items.length}</span>
          <Icon name="chevronDown" size={14} />
        </button>
      </Heading>
      <div id={body} className={place === "home" ? "return-list" : undefined} hidden={folded}>{children}</div>
    </section>
  );
}
