/**
 * 页面标题与描述。
 *
 * SSG 阶段由 `scripts/prerender.ts` 直接写进 HTML；客户端切换路由时用这个
 * hook 更新 `document.title` 与 meta description。
 */

import { useEffect } from "react";

export function useDocumentMeta(title: string, description?: string): void {
  useEffect(() => {
    document.title = title;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "description");
      document.head.appendChild(meta);
    }
    if (description) {
      meta.setAttribute("content", description);
    }
  }, [title, description]);
}
