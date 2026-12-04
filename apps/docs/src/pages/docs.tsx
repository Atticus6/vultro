/** 文档页：按当前 URL 找内容，找不到时回退到 404。 */
import { useEffect } from "react";
import { useRouterState } from "@tanstack/react-router";
import { DocsArticle } from "../components/docs-article";
import { DocsLayout } from "../components/docs-layout";
import { getDocPage, getPageMeta } from "../lib/content";
import { useDocumentMeta } from "../lib/use-document-meta";
import { NotFoundPage } from "./not-found";

export function DocsPage() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const page = getDocPage(pathname);
  const meta = getPageMeta(pathname);
  useDocumentMeta(meta.title, meta.description);

  useEffect(() => {
    if (!page) return;
    if (window.location.hash) {
      const id = decodeURIComponent(window.location.hash.slice(1));
      window.setTimeout(() => {
        document.getElementById(id)?.scrollIntoView({ block: "start" });
      }, 0);
      return;
    }
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [page]);

  if (!page) return <NotFoundPage />;

  return (
    <DocsLayout page={page}>
      <DocsArticle page={page} />
    </DocsLayout>
  );
}
