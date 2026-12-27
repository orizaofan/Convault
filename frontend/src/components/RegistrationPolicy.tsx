import { SettingsBlock } from "./SettingsBlock";
import { useState } from "react";
import { api } from "../api";
import { tr } from "../i18n";
import { SettingsReadNotice, useSettingsRead } from "./SettingsRead";

export default function RegistrationPolicy() {
  const policy = useSettingsRead<{ require_invite: boolean }>("/api/admin/registration-policy");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function change(require_invite: boolean) {
    setBusy(true);
    setMessage("");
    try {
      const saved = await api<{ require_invite: boolean }>("PUT", "/api/admin/registration-policy", { require_invite });
      policy.setData(saved);
      setMessage(tr("注册方式已保存"));
    } catch (err) {
      setMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <SettingsBlock className="settings-group padded" title={tr("新用户注册")}>
    <SettingsReadNotice label={tr("注册方式")} read={policy} />
    {policy.data && <label className="check-row">
      <input type="checkbox" checked={policy.data.require_invite} disabled={busy}
        onChange={(e) => void change(e.target.checked)} />
      {tr("新用户必须通过邀请注册")}
    </label>}
    <p className="muted small">{tr("关闭后，任何人都可以通过 Google 或用户名密码注册。已有账号可正常登录。")}</p>
    {message && <p role="status">{message}</p>}
  </SettingsBlock>;
}
