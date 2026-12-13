import { useEffect, useState } from "react";
import { api } from "../api";
import { localizeServerText } from "../i18n";

export function consumeGoogleAuthQuery(): { error: string; linked: boolean } {
  if (typeof window === "undefined" || !window.location.search) {
    return { error: "", linked: false };
  }
  const params = new URLSearchParams(window.location.search);
  const rawErr = params.get("google_error");
  const linked = params.get("google_linked") === "1";
  if (rawErr == null && !linked) {
    return { error: "", linked: false };
  }
  params.delete("google_error");
  params.delete("google_linked");
  const rest = params.toString();
  const cleanUrl = `${window.location.pathname}${rest ? `?${rest}` : ""}${window.location.hash}`;
  window.history.replaceState(window.history.state, "", cleanUrl);
  return { error: rawErr ? localizeServerText(rawErr) : "", linked };
}

export function useGoogleAuthNotice(): { error: string; linked: boolean; clearError: () => void } {
  const [notice, setNotice] = useState(() => consumeGoogleAuthQuery());
  useEffect(() => {
    if (!window.location.search) return;
    const next = consumeGoogleAuthQuery();
    if (next.error || next.linked) setNotice(next);
  }, []);
  return {
    error: notice.error,
    linked: notice.linked,
    clearError: () => setNotice((prev) => ({ ...prev, error: "" })),
  };
}

export default function GoogleAuthButton({
  href, post,
  label,
  className = "",
}: {
  href?: string;
  post?: { path: string; body?: object };
  label: string;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const css = `btn google-auth-btn ${className}`;
  const content = (<>
      <svg className="google-g-icon" width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
        <path
          fill="#4285F4"
          d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v2.98h3.86c2.26-2.09 3.56-5.17 3.56-8.8Z"
        />
        <path
          fill="#34A853"
          d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-2.98c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24Z"
        />
        <path
          fill="#FBBC05"
          d="M5.27 14.31A7.28 7.28 0 0 1 4.89 12c0-.81.14-1.59.38-2.31V6.6H1.29A11.99 11.99 0 0 0 0 12c0 1.93.46 3.77 1.29 5.4l3.98-3.09Z"
        />
        <path
          fill="#EA4335"
          d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.6l3.98 3.09c.95-2.85 3.6-4.94 6.73-4.94Z"
        />
      </svg>
      <span>{label}</span>
    </>);
  if (!post) return <a className={css} href={href}>{content}</a>;
  return <>
    <button type="button" className={css} disabled={busy} onClick={async () => {
      setBusy(true);
      setError("");
      try {
        const result = await api<{url: string}>("POST", post.path, post.body);
        window.location.assign(result.url);
      } catch (e) { setError((e as Error).message); setBusy(false); }
    }}>{content}</button>
    {error && <span role="alert" className="error-text small">{error}</span>}
  </>;
}
