import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { formatAgo, formatDate } from "../format";
import { tr } from "../i18n";
import { notify } from "./Dialog";
import Icon from "./Icon";
import { SettingsReadNotice, useSettingsRead } from "./SettingsRead";
import "./LoginSessions.css";

interface LoginSession {
  id: string;
  current: boolean;
  browser: string | null;
  system: string | null;
  kind: "computer" | "phone" | "tablet" | "unknown";
  created_at: string;
  last_seen_at: string;
}

const SHOWN = 4;
const LEAVE_MS = 220; // the row's transition in LoginSessions.css

const deviceName = (s: LoginSession) => [s.browser, s.system].filter(Boolean).join(" · ") || tr("未知设备");

/** Where this account is signed in. One click ends one device; ending all others asks once, in place. */
export default function LoginSessions() {
  const read = useSettingsRead<{ items: LoginSession[] }>("/api/auth/sessions");
  const { setData } = read;
  const [ending, setEnding] = useState<ReadonlySet<string>>(new Set()); // waiting for the server
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set()); // ended, sliding away
  const [showAll, setShowAll] = useState(false);
  const [asking, setAsking] = useState(false);
  const [endingAll, setEndingAll] = useState(false);
  const [said, setSaid] = useState("");
  const list = useRef<HTMLUListElement>(null);
  const askButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const wasAsking = useRef(false);

  useEffect(() => {
    if (asking) confirmButton.current?.focus();
    else if (wasAsking.current) askButton.current?.focus();
    wasAsking.current = asking;
  }, [asking]);

  const items = read.data?.items ?? [];
  const others = items.filter((s) => !s.current && !leaving.has(s.id));
  const visible = showAll ? items : items.slice(0, SHOWN + 1);
  const hidden = items.length - visible.length;

  function remove(ids: string[]) {
    setLeaving((cur) => new Set([...cur, ...ids]));
    window.setTimeout(() => {
      setData((cur) => cur && { items: cur.items.filter((s) => !ids.includes(s.id)) });
      setLeaving((cur) => new Set([...cur].filter((id) => !ids.includes(id))));
    }, LEAVE_MS);
  }

  async function end(s: LoginSession) {
    setEnding((cur) => new Set([...cur, s.id]));
    try {
      await api("DELETE", `/api/auth/sessions/${s.id}`).catch((err) => {
        if (!(err instanceof ApiError && err.status === 404)) throw err; // it had already ended
      });
      // The button goes away with its row: hand the keyboard to a neighbour.
      const row = list.current?.querySelector(`[data-session="${s.id}"]`);
      if (row && (document.activeElement === document.body || row.contains(document.activeElement))) {
        const next = [row.nextElementSibling, row.previousElementSibling].map((el) => el?.querySelector("button")).find(Boolean);
        (next ?? list.current)?.focus();
      }
      setSaid(tr("已退出 {device}", { device: deviceName(s) }));
      remove([s.id]);
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setEnding((cur) => new Set([...cur].filter((id) => id !== s.id)));
    }
  }

  async function endOthers() {
    setEndingAll(true);
    try {
      const { ended } = await api<{ ended: number }>("POST", "/api/auth/sessions/end-others");
      list.current?.focus();
      wasAsking.current = false;
      setAsking(false);
      setSaid(tr("已退出其他 {n} 台设备", { n: ended }));
      remove(others.map((s) => s.id));
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setEndingAll(false);
    }
  }

  return (
    <section aria-labelledby="login-sessions-title">
      <h4 className="settings-group-title" id="login-sessions-title">{tr("登录设备")}</h4>
      <SettingsReadNotice label={tr("登录设备")} read={read} />
      {read.data && (
        <div className="settings-group login-sessions">
          <ul ref={list} tabIndex={-1} aria-labelledby="login-sessions-title">
            {visible.map((s) => {
              const busy = ending.has(s.id) || endingAll;
              return (
                <li key={s.id} data-session={s.id} className={leaving.has(s.id) ? "leaving" : ""}>
                  <div>
                    <div className="settings-row">
                      <span className="login-session-icon" aria-hidden="true">
                        <Icon name={s.kind === "phone" || s.kind === "tablet" ? "phone" : s.kind === "computer" ? "computer" : "globe"} size={20} />
                      </span>
                      <div className="settings-row-text">
                        <span className="settings-row-title">
                          {deviceName(s)}
                          {s.current && <span className="pill ok">{tr("本机")}</span>}
                        </span>
                        <span className="settings-row-sub">
                          {s.current ? tr("正在使用") : tr("{ago}使用", { ago: formatAgo(s.last_seen_at) })}
                          {" · "}{tr("{date}登录", { date: formatDate(s.created_at) })}
                        </span>
                      </div>
                      {!s.current && (
                        <button type="button" className="btn small ghost" disabled={busy || leaving.has(s.id)}
                          aria-label={tr("退出 {device}", { device: deviceName(s) })} onClick={() => void end(s)}>
                          {ending.has(s.id) ? tr("正在退出…") : tr("退出")}
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          {hidden > 0 && (
            <button type="button" className="login-sessions-more" onClick={() => setShowAll(true)}>
              {tr("再显示 {n} 台", { n: hidden })}<Icon name="chevronDown" size={14} />
            </button>
          )}
          {others.length > 1 && (
            <div className="settings-row login-sessions-all" onKeyDown={(e) => {
              if (e.key === "Escape" && asking && !endingAll) { e.stopPropagation(); setAsking(false); }
            }}>
              {asking ? (
                <>
                  <span className="settings-row-sub">{tr("其他 {n} 台设备需要重新登录。", { n: others.length })}</span>
                  <span className="login-sessions-confirm">
                    <button type="button" className="btn small ghost" disabled={endingAll} onClick={() => setAsking(false)}>{tr("取消")}</button>
                    <button ref={confirmButton} type="button" className="btn small danger-solid" disabled={endingAll} onClick={() => void endOthers()}>
                      {endingAll ? tr("正在退出…") : tr("全部退出")}
                    </button>
                  </span>
                </>
              ) : (
                <button ref={askButton} type="button" className="btn small danger ghost" onClick={() => setAsking(true)}>
                  {tr("退出其他所有设备")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <p className="sr-only" role="status">{said}</p>
    </section>
  );
}
