import { LOCALES, type Locale } from "../i18n";
import { tr } from "../i18n";

/** Which language a copyable text is written in (agent instructions, invitations). It starts at the
 *  interface language and does not change the interface. */
export default function LangPick({ value, onChange, label }: { value: Locale; onChange: (l: Locale) => void; label?: string }) {
  return (
    <span className="lang-pick" role="radiogroup" aria-label={label ?? tr("指令语言")}>
      {LOCALES.map(([l, name]) => (
        <button key={l} type="button" role="radio" aria-checked={value === l} className={value === l ? "active" : ""} lang={l === "zh" ? "zh-CN" : "en"} onClick={() => onChange(l)}>
          {name}
        </button>
      ))}
    </span>
  );
}
