import { useEffect, useRef, useState } from "react";
import { ApiError } from "../api";
import { tr } from "../i18n";
import { useActionCooldown, useSingleAction } from "../useActionCooldown";
import type { LoginResult } from "./Login";

type Challenge = { id: string; png: string };

export function useLoginCaptcha(username: string, busy: boolean, setError: (message: string) => void) {
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [answer, setAnswer] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const cooldown = useActionCooldown();
  const input = useRef<HTMLInputElement>(null);
  const retry = cooldown.label("login");

  useEffect(() => {
    setChallenge(null);
    setAnswer("");
  }, [username]);

  useEffect(() => {
    if (challenge && !busy && !refreshing) input.current?.focus();
  }, [challenge, busy, refreshing]);

  async function login(password: string) {
    try {
      return await cooldown.post<LoginResult>("login", "/api/auth/login", {
        username: username.trim(), password,
        ...(challenge && { captcha_id: challenge.id, captcha_answer: answer }),
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setChallenge(err.data?.captcha ?? null);
        setAnswer("");
      }
      throw err;
    }
  }

  const refresh = useSingleAction(async () => {
    if (busy || refreshing || retry) return;
    setRefreshing(true);
    setError("");
    try {
      const r = await cooldown.post<{ captcha: Challenge | null }>("login", "/api/auth/login/captcha", { username: username.trim() });
      setChallenge(r.captcha);
      setAnswer("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRefreshing(false);
    }
  });

  const field = challenge && (
    <div className="login-captcha">
      <label>
        {tr("图形验证码")}
        <input ref={input} inputMode="numeric" pattern="[0-9]{5}" autoComplete="off" maxLength={5}
          value={answer} disabled={busy || refreshing} placeholder={tr("5 位数字")}
          onChange={e => setAnswer(e.target.value.replace(/\D/g, ""))} />
      </label>
      <button type="button" className="captcha-refresh" disabled={busy || refreshing || !!retry}
        aria-label={tr("更换验证码")} onClick={refresh}>
        <img width="125" height="44" src={"data:image/png;base64," + challenge.png} alt={tr("图形验证码")} />
        <span>{refreshing ? tr("加载中…") : tr("换一张")}</span>
      </button>
    </div>
  );
  return { login, field, retry, refreshing, blocked: !!retry || refreshing || (!!challenge && answer.length !== 5) };
}
