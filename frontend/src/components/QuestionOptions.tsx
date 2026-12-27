import { useEffect, useRef, useState } from "react";
import type { QuestionOption } from "../api";
import { tr } from "../i18n";
import { useSingleAction } from "../useActionCooldown";
import Icon from "./Icon";
import "./QuestionOptions.css";

/** The executor's ready answers. One tap sends the label; typing an answer stays possible beside it. */
export default function QuestionOptions({ options, chosen, onChoose }: {
  options: QuestionOption[];
  chosen?: string; // the answer on record, once there is one
  onChoose?: (label: string) => Promise<void>; // absent: read-only, answered, replaced or expired
}) {
  const [sending, setSending] = useState<string>();
  const [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const choose = useSingleAction(async (label: string) => {
    if (!onChoose) return;
    setSending(label);
    setError("");
    try {
      await onChoose(label);
    } catch (e) {
      if (mounted.current) setError((e as Error).message);
    } finally {
      if (mounted.current) setSending(undefined);
    }
  });
  return (
    <div className="question-options" role="group" aria-label={tr("可选的回答")} aria-busy={!!sending}>
      {options.map(o => {
        const picked = (sending ?? chosen) === o.label;
        return (
          <button key={o.label} type="button" disabled={!onChoose || !!sending} data-picked={picked || undefined}
            className="question-option" onClick={() => void choose(o.label)}>
            <span className="question-option-copy">
              <span className="question-option-label">{o.label}
                {o.recommended && <span className="question-option-tag">{tr("建议")}</span>}
              </span>
              {o.detail && <span className="question-option-detail">{o.detail}</span>}
            </span>
            <span className="question-option-mark" aria-hidden="true">
              {picked && <Icon name={sending ? "refresh" : "check"} size={15} className={sending ? "spin" : undefined} />}
            </span>
            {picked && <span className="sr-only">{sending ? tr("发送中…") : tr("已选择")}</span>}
          </button>
        );
      })}
      {error && <p className="error-text small" role="alert">{error}</p>}
    </div>
  );
}
