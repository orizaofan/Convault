import { useRef } from "react";
import { LOCALES, loadLocale, tr, type Locale } from "../i18n";

/** Which language a copyable text is written in (agent instructions, invitations). It starts at the
 *  interface language and does not change the interface. */
export default function LangPick({ value, onChange, label }: { value: Locale; onChange: (l: Locale) => void; label?: string }) {
  const last = useRef(value);
  // The text built with tIn(l) needs that language's table first. The latest click wins.
  function pick(l: Locale) {
    last.current = l;
    loadLocale(l).then(
      () => last.current === l && onChange(l),
      (e) => console.warn("i18n: could not load", l, e),
    );
  }
  return (
    <span className="lang-pick" role="radiogroup" aria-label={label ?? tr("指令语言")}>
      {LOCALES.map(([l, name]) => (
        <button key={l} type="button" role="radio" aria-checked={value === l} className={value === l ? "active" : ""} lang={l === "zh" ? "zh-CN" : "en"} onClick={() => pick(l)}>
          {name}
        </button>
      ))}
    </span>
  );
}
