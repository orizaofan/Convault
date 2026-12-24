import type { Message } from "../api";
import { tr } from "../i18n";
import "./CorrectionCheck.css";

interface Props {
  check: NonNullable<Message["correction_check"]>;
  previous?: boolean;
  onLocate?: (seq: number) => void;
}

export default function CorrectionCheck({ check, onLocate, previous }: Props) {
  const { findings = [], decision, more } = check;
  if (check.state === "pending") return <span className="correction-note">{tr("待管家核对")}</span>;

  const counts = { changed: 0, unchanged: 0, uncertain: 0 };
  for (const f of findings) counts[f.status]++;
  const labels = {
    changed: tr("建议修改"),
    unchanged: tr("可以保留"),
    uncertain: decision ? tr("待确认") : tr("依据不足"),
  };
  const summary = [
    tr("管家核对"),
    counts.changed && tr("{n} 份建议修改", { n: counts.changed }),
    counts.uncertain && tr("{n} 份未确定", { n: counts.uncertain }),
    !counts.changed && !counts.uncertain && counts.unchanged && tr("{n} 份可保留", { n: counts.unchanged }),
  ].filter(Boolean).join(" · ");
  return (
    <div className={previous ? "correction-history" : "correction-note"}>
      {!previous && (decision || check.impact) && <div className="correction-decision">{decision || check.impact}</div>}
      <details>
        <summary>{previous ? tr("上次核对（待更新）") : summary}</summary>
        {previous && (decision || check.impact) && <div className="correction-decision">{decision || check.impact}</div>}
        {findings.map(f => (
          <div key={f.seq} className="correction-finding">
            <div className="correction-reason">
              {onLocate ? (
                <button type="button" onClick={() => onLocate(f.seq)}
                  aria-label={tr("查看原文 #{n}", { n: f.seq })}>{tr("原文")} #{f.seq}</button>
              ) : <span>#{f.seq}</span>}
              <div><strong>{labels[f.status]}</strong> · {f.reason}</div>
            </div>
            {f.original && <div><q>{f.original}</q></div>}
            {f.draft && <div className="correction-draft">{f.draft}</div>}
          </div>
        ))}
        <div>{more ? tr("仅核对最近的部分关联文字，原稿未改动。") : tr("仅核对本会话中直接引用的文字，原稿未改动。")}</div>
      </details>
    </div>
  );
}
