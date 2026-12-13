import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";
import { tr } from "./i18n";

/** A disabled button alone cannot prevent two activations before React commits the next render. */
export function useSingleAction<Args extends unknown[]>(action: (...args: Args) => Promise<void>) {
  const active = useRef(false);
  return async (...args: Args) => {
    if (active.current) return;
    active.current = true;
    try {
      await action(...args);
    } finally {
      active.current = false;
    }
  };
}

/** Per-resource deadlines, reconciled with the server even after a reload or a second tab. */
export function useActionCooldown() {
  const [pending, setPending] = useState("");
  const [deadlines, setDeadlines] = useState<Record<string, { end: number; submitted: boolean }>>({});
  useEffect(() => {
    if (!Object.keys(deadlines).length) return;
    const timer = window.setTimeout(() => {
      setDeadlines(current => Object.fromEntries(Object.entries(current).filter(([, value]) => value.end > Date.now())));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [deadlines]);

  function wait(key: string, seconds: number, submitted = false) {
    const end = Date.now() + seconds * 1000;
    setDeadlines(current => ({ ...current, [key]: { end, submitted } }));
  }

  async function post<T>(key: string, path: string, body?: unknown) {
    setPending(key);
    try {
      const result = await api<T & { retry_after?: number; ok?: boolean }>("POST", path, body);
      if (result?.retry_after) wait(key, result.retry_after, result.ok !== false);
      return result;
    } catch (err) {
      if (err instanceof ApiError && err.retryAfter) wait(key, err.retryAfter);
      throw err;
    } finally {
      setPending("");
    }
  }

  function label(key: string) {
    const deadline = deadlines[key];
    if (!deadline) return "";
    const seconds = Math.ceil((deadline.end - Date.now()) / 1000);
    if (seconds <= 0) return "";
    return deadline.submitted ? tr("已提交 · {seconds}s", { seconds }) : tr("{seconds} 秒后可重试", { seconds });
  }

  return { label, post, pending };
}
