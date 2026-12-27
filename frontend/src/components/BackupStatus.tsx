import { useEffect, useId, useRef, useState } from "react";
import { api } from "../api";
import { formatAgo, formatBytes, formatDateTime } from "../format";
import { tr } from "../i18n";
import { notify } from "./Dialog";
import Icon from "./Icon";
import "./BackupStatus.css";

export interface BackupInfo {
  last_at: string | null;
  bytes: number | null;
  reminder_days: number;
  overdue: boolean;
}

const RECHECK_MS = 3600_000;

/** For administrators: whether the installation is due for a backup. Quiet about its own failures. */
export function useBackupReminder(enabled: boolean): BackupInfo | null {
  const [info, setInfo] = useState<BackupInfo | null>(null);
  useEffect(() => {
    if (!enabled) {
      setInfo(null);
      return;
    }
    let active = true;
    const check = () => {
      if (document.hidden) return;
      api<BackupInfo>("GET", "/api/ops/backup").then((b) => active && setInfo(b), () => {});
    };
    check();
    const timer = window.setInterval(check, RECHECK_MS);
    window.addEventListener("convault:backup-changed", check); // the setting below was just changed
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("convault:backup-changed", check);
    };
  }, [enabled]);
  return info?.overdue ? info : null;
}

export const backupReminderText = (b: BackupInfo) =>
  b.last_at ? tr("上次备份：{ago}", { ago: formatAgo(b.last_at) }) : tr("还没有备份过");

function Command({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>();
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      notify(tr("没能复制：浏览器不允许访问剪贴板。可以选中文字后手动复制。"));
    }
  }
  return (
    <div className="backup-command">
      <span className="settings-row-sub">{label}</span>
      <div>
        <code>{text}</code>
        <button type="button" className={`icon-btn${copied ? " copied" : ""}`} onClick={() => void copy()}
          aria-label={copied ? tr("已复制") : tr("复制：{label}", { label })} title={copied ? tr("已复制") : tr("复制")}>
          <Icon name={copied ? "check" : "copy"} size={16} />
        </button>
      </div>
    </div>
  );
}

export default function BackupStatus({ backup }: { backup: BackupInfo }) {
  const [info, setInfo] = useState(backup);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const steps = useId();
  useEffect(() => { if (!saving) setInfo(backup); }, [backup]); // eslint-disable-line react-hooks/exhaustive-deps

  async function remind(days: number) {
    const before = info;
    setInfo({ ...info, reminder_days: days });
    setSaving(true);
    try {
      setInfo(await api<BackupInfo>("PUT", "/api/ops/backup", { reminder_days: days }));
      window.dispatchEvent(new Event("convault:backup-changed"));
    } catch (err) {
      setInfo(before);
      notify((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="backup-status" aria-labelledby="backup-title">
      <h4 className="settings-group-title" id="backup-title">{tr("备份")}</h4>
      <div className="settings-group">
        <div className="settings-row">
          <span className={`backup-icon${info.overdue ? " due" : info.last_at ? " ok" : ""}`} aria-hidden="true">
            <Icon name={info.overdue ? "clock" : info.last_at ? "check" : "archive"} size={18} />
          </span>
          <div className="settings-row-text">
            <span className="settings-row-title">
              {backupReminderText(info)}
              {info.overdue && <span className="pill warn">{tr("该备份了")}</span>}
            </span>
            <span className="settings-row-sub">
              {info.last_at
                ? <><span>{formatDateTime(info.last_at)}</span> · <span>{formatBytes(info.bytes ?? 0)}</span></>
                : tr("用备份脚本完成一次备份后，时间会显示在这里。")}
            </span>
          </div>
          <button type="button" className="btn small ghost backup-how" aria-expanded={open} aria-controls={steps} onClick={() => setOpen(!open)}>
            {tr("如何备份")}<Icon name="chevronDown" size={14} />
          </button>
        </div>
        <div className={`backup-steps${open ? " open" : ""}`} id={steps}>
          <div>
            <Command label={tr("在服务器的安装目录运行")} text="scripts/backup.sh" />
            <Command label={tr("或每天凌晨 4 点自动备份（加入 crontab，换成您的安装目录）")}
              text="0 4 * * * cd /path/to/convault && scripts/backup.sh" />
            <p className="settings-row-sub">{tr("备份时服务会短暂停止，完成后自动恢复。请另存一份到其他机器，并定期清理旧备份。")}</p>
          </div>
        </div>
        <label className="settings-row">
          <span className="settings-row-text">
            <span className="settings-row-title">{tr("备份提醒")}</span>
            <span className="settings-row-sub">{tr("仅管理员可见。如果用其他方式备份，可以关闭。")}</span>
          </span>
          <select value={info.reminder_days} disabled={saving} onChange={(e) => void remind(Number(e.target.value))}>
            {[1, 7, 14, 30].map((n) => <option key={n} value={n}>{tr("超过 {n} 天", { n })}</option>)}
            <option value={0}>{tr("不提醒")}</option>
          </select>
        </label>
      </div>
    </section>
  );
}
