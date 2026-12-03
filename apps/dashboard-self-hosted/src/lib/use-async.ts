import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 极简异步资源 hook。
 *
 * Dashboard 里只有少数接口走 HTTP（usage / json_schemas / 日志），不值得
 * 为此引入 React Query。这个 hook 提供三件必要能力：
 *
 * - 依赖变化时重新请求，并丢弃过期响应（用 requestId 防止竞态）；
 * - 可选的轮询（日志页用）；
 * - `reload()` 手动刷新。
 *
 * `loader` 用 ref 保存，允许调用方直接写内联箭头函数而不必 `useCallback`；
 * 真正的依赖由 `deps` 显式声明，避免每次渲染都发请求。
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
