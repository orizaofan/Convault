import { LOCALES, setLocale, useLocale, type Locale } from "../i18n";

/** The interface language switch (sign-in page, Settings › 账户). Its label is bilingual so it can be
 *  found in either language; switching keeps the page, drafts and uploads as they are. */
export default function LangSwitch({ className = "" }: { className?: string }) {
  const current = useLocale();
  return (
    <label className={`lang-switch ${className}`}>
      <span aria-hidden>🌐</span>
      <select value={current} onChange={(e) => setLocale(e.target.value as Locale)} aria-label="Language / 语言"> {/* i18n-ignore */}
        {LOCALES.map(([l, name]) => (
          <option key={l} value={l} lang={l === "zh" ? "zh-CN" : "en"}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}
