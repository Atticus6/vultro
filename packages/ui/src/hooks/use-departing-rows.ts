import { useLayoutEffect, useRef, useState } from "react";

const EXIT_MS = 1440;

/** 同一订阅范围内保留刚消失的行，给退出动画留出时间。 */
export function useDepartingRows<T extends { _id: string }>(
  scope: string,
  rows: readonly T[] | undefined,
) {
  const previous = useRef({ scope, rows });
  const [departures, setDepartures] = useState<{
    scope: string;
    entries: Map<string, { row: T; index: number; expires: number }>;
  }>({ scope, entries: new Map() });

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { scope, rows };
    if (before.scope !== scope || !rows || !before.rows || before.rows === rows)
      return;
    const ids = new Set(rows.map((row) => row._id));
    const removed = before.rows.flatMap((row, index) =>
      ids.has(row._id) ? [] : [{ row, index }],
    );
    if (removed.length === 0) return;
    const expires = Date.now() + EXIT_MS;
    setDepartures((current) => {
      const entries = new Map(
        current.scope === scope ? current.entries : undefined,
      );
      for (const entry of removed)
        entries.set(entry.row._id, { ...entry, expires });
      return { scope, entries };
    });
  }, [scope, rows]);

  useLayoutEffect(() => {
    if (departures.scope !== scope || !departures.entries.size) return;
    const deadline = Math.min(
      ...Array.from(departures.entries.values(), (entry) => entry.expires),
    );
    const timer = setTimeout(
      () => {
        setDepartures((current) => ({
          ...current,
          entries: new Map(
            [...current.entries].filter(
              ([, entry]) => entry.expires > Date.now(),
            ),
          ),
        }));
      },
      Math.max(0, deadline - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [departures, scope]);

  const visible = [...(rows ?? [])];
  const exiting = new Set<string>();
  if (rows && departures.scope === scope) {
    const ids = new Set(rows.map((row) => row._id));
    for (const { row, index } of [...departures.entries.values()].sort(
      (a, b) => a.index - b.index,
    )) {
      if (ids.has(row._id)) continue;
      visible.splice(index, 0, row);
      exiting.add(row._id);
    }
  }
  return { visible, exiting };
}
