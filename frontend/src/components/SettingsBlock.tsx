import type { ReactNode } from "react";

/** One titled part of a settings page. The title and what it means sit above the card, never inside it. */
export function SettingsBlock({ title, note, action, className, blockClass = "", children }: {
  title: string;
  note?: ReactNode;
  action?: ReactNode;
  className: string;
  blockClass?: string;
  children: ReactNode;
}) {
  return (
    <section className={`settings-block ${blockClass}`} aria-label={title}>
      <div className="settings-block-head">
        <h4 className="settings-group-title">{title}</h4>
        {action}
      </div>
      {note && <p className="settings-block-note">{note}</p>}
      <div className={className}>{children}</div>
    </section>
  );
}
