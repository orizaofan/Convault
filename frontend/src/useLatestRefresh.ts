import { useCallback, useEffect, useRef } from "react";

// A burst of events during a slow read needs one more fresh snapshot, not a
// queue of identical requests. State belongs to the mounted user/space view.
export function useLatestRefresh() {
  const running = useRef<{ next?: () => Promise<void> } | null>(null);
  useEffect(() => () => { running.current = null; }, []);
  return useCallback(async (read: () => Promise<void>) => {
    if (running.current) {
      running.current.next = read;
      return;
    }
    const job: { next?: () => Promise<void> } = {};
    running.current = job;
    try {
      let current: (() => Promise<void>) | undefined = read;
      while (current && running.current === job) {
        job.next = undefined;
        await current();
        current = job.next;
      }
    } finally {
      if (running.current === job) running.current = null;
    }
  }, []);
}
