import { useEffect, useState } from "react";

/** 按部署和组件记住已选表。有表名的链接仍优先使用链接参数。 */
export function useRememberedTable(
  scope: readonly string[],
  tables: readonly string[] | undefined,
  requested: string | undefined,
  fallback = tables?.[0],
) {
  const key = "vultro.dashboard.active-table:" + JSON.stringify(scope);
  const [cached, setCached] = useState<{ key: string; table: string | null }>();
  useEffect(() => {
    let table: string | null = null;
    try {
      table = window.localStorage.getItem(key);
    } catch {
      // 浏览器禁用存储时，首次进入仍可选择默认表。
    }
    setCached({ key, table });
  }, [key]);

  const remembered = cached?.key === key ? cached.table : null;
  const activeTable =
    requested && tables?.includes(requested)
      ? requested
      : remembered && tables?.includes(remembered)
        ? remembered
        : cached?.key === key
          ? fallback
          : undefined;

  useEffect(() => {
    if (!activeTable || cached?.key !== key) return;
    try {
      window.localStorage.setItem(key, activeTable);
    } catch {
      // 存储失败不影响当前页面。
    }
    if (cached.table !== activeTable) setCached({ key, table: activeTable });
  }, [activeTable, cached, key]);

  return activeTable;
}
