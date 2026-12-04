/**
 * 高亮当前阅读位置对应的目录项。
 *
 * 用 IntersectionObserver 观察正文里的 h2/h3：进入视口上方区域的标题里，
 * 取最靠上的一个作为 active。这样滚动时不依赖 scroll 事件，性能更好。
 */

import { useEffect, useState } from "react";

export function useActiveHeading(ids: string[]): string | undefined {
  const [active, setActive] = useState<string | undefined>(ids[0]);
  const key = ids.join("|");

  useEffect(() => {
    setActive(ids[0]);
    if (ids.length === 0) return;

    const visible = new Map<string, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            visible.set(entry.target.id, entry.boundingClientRect.top);
          } else {
            visible.delete(entry.target.id);
          }
        }
        const first = [...visible.entries()].sort((a, b) => a[1] - b[1])[0];
        if (first) setActive(first[0]);
      },
      { rootMargin: "-88px 0px -68% 0px", threshold: 0 },
    );

    for (const id of ids) {
      const element = document.getElementById(id);
      if (element) observer.observe(element);
    }
    return () => observer.disconnect();
    // ids 是派生数组，用 join 后的 key 作为依赖，避免每次 render 重新观察。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return active;
}
