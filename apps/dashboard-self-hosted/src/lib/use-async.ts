import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Minimal async resource hook.
 *
 * Only a few dashboard endpoints use HTTP (usage / json_schemas / logs), which does
 * not justify React Query. This hook provides the three capabilities needed:
 *
 * - refetch when deps change and drop stale responses (requestId prevents races);
 * - optional polling (used by the logs page);
 * - `reload()` for a manual refresh.
 *
 * `loader` is held in a ref so callers can pass inline arrow functions without
 * `useCallback`; real dependencies are declared explicitly in `deps` to avoid a request on every render.
 */
export function useAsyncResource<T>(
  loader: () => Promise<T>,
  deps: unknown[],
  options: { intervalMs?: number } = {},
): {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  reload: () => void;
} {
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const requestId = useRef(0);

  const reload = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    const id = ++requestId.current;
    let cancelled = false;
    setLoading(true);

    const run = async () => {
      try {
        const next = await loaderRef.current();
        if (cancelled || id !== requestId.current) return;
        setData(next);
        setError(undefined);
      } catch (cause) {
        if (cancelled || id !== requestId.current) return;
        setError(cause instanceof Error ? cause : new Error(String(cause)));
      } finally {
        if (!cancelled && id === requestId.current) setLoading(false);
      }
    };

    void run();

    let timer: ReturnType<typeof setInterval> | undefined;
    if (options.intervalMs && options.intervalMs > 0) {
      timer = setInterval(() => void run(), options.intervalMs);
    }

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce, options.intervalMs]);

  return { data, error, loading, reload };
}
