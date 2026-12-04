/**
 * 文档正文。
 *
 * 页面 HTML 在构建期已经由 marked + Shiki 生成，所以这里只负责：
 * - 标题、描述、阅读时间、编辑入口；
 * - 拦截正文里的站内链接，改用 TanStack Router 导航；
 * - 给代码块加「复制」按钮（只在浏览器执行）；
 * - 上一篇 / 下一篇。
 */

import { useEffect, useRef, type MouseEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, Clock3, Pencil } from "lucide-react";
import { Badge } from "@vultro/ui/components/badge";
import { cn } from "@vultro/ui/lib/utils";
import type { DocPage } from "../../content/types";
import { githubUrl } from "../lib/content";
import { SmartLink } from "./smart-link";
import { TableOfContents } from "./table-of-contents";

/** 复制文本；优先 Clipboard API，不可用时回退到隐藏 textarea。 */
async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

export function DocsArticle({ page }: { page: DocPage }) {
  const contentRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const sectionHref = page.section === "overview" ? "/docs" : `/docs/${page.section}`;
  const readingMinutes = Math.max(1, Math.round(page.text.length / 400));

  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;

    const cleanups: Array<() => void> = [];

    for (const pre of root.querySelectorAll("pre")) {
      if (pre.parentElement?.classList.contains("code-block")) continue;

      const wrapper = document.createElement("div");
      wrapper.className = "code-block";
      pre.parentNode?.insertBefore(wrapper, pre);
      wrapper.appendChild(pre);

      const button = document.createElement("button");
      button.type = "button";
      button.className = "code-copy";
      button.textContent = "复制";

      const onClick = () => {
        void copyText(pre.innerText).then(
          () => {
            button.textContent = "已复制";
            window.setTimeout(() => {
              button.textContent = "复制";
            }, 1500);
          },
          () => {
            button.textContent = "复制失败";
            window.setTimeout(() => {
              button.textContent = "复制";
            }, 1500);
          },
        );
      };

      button.addEventListener("click", onClick);
      wrapper.appendChild(button);
      cleanups.push(() => {
        button.removeEventListener("click", onClick);
        wrapper.replaceWith(pre);
      });
    }

    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [page.href]);

  const handleContentClick = (event: MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as HTMLElement).closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href || href.startsWith("#")) return;
    if (!href.startsWith("/") || href.startsWith("//")) return;
    if (anchor.target && anchor.target !== "_self") return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

    event.preventDefault();
    const url = new URL(href, window.location.href);
    void navigate({
      to: url.pathname as never,
      hash: url.hash ? url.hash.slice(1) : undefined,
    });
  };

  return (
    <div className="px-4 py-8 sm:px-6 md:px-8 xl:flex xl:gap-10">
      <article id="top" className="min-w-0 max-w-[860px] flex-1">
        <nav className="mb-4 flex items-center gap-1.5 text-xs text-muted-foreground">
          <SmartLink href="/docs" className="hover:text-foreground">
            文档
          </SmartLink>
          <span>/</span>
          <SmartLink href={sectionHref} className="hover:text-foreground">
            {page.sectionTitle}
          </SmartLink>
          <span>/</span>
          <span className="truncate text-foreground">{page.title}</span>
        </nav>

        <Badge variant="outline" className="mb-3">
          {page.sectionTitle}
        </Badge>
        <h1 className="text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
          {page.title}
        </h1>
        {page.description ? (
          <p className="mt-3 max-w-2xl text-base leading-relaxed text-muted-foreground">
            {page.description}
          </p>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 border-b pb-5 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <Clock3 className="size-3.5" />约 {readingMinutes} 分钟
          </span>
          <a
            href={`${githubUrl}/blob/main/apps/docs/content/docs/${page.file}.md`}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1.5 transition-colors hover:text-foreground"
          >
            <Pencil className="size-3.5" />
            编辑此页
          </a>
        </div>

        <div
          ref={contentRef}
          className="docs-prose mt-8"
          onClick={handleContentClick}
          dangerouslySetInnerHTML={{ __html: page.html }}
        />

        <nav className="mt-14 grid gap-3 border-t pt-6 sm:grid-cols-2">
          {page.prev ? (
            <SmartLink
              href={page.prev.href}
              className={cn(
                "group flex min-h-20 flex-col justify-center rounded-xl border p-4 transition-colors hover:border-primary/40 hover:bg-muted/50",
              )}
            >
              <span className="mb-1 inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                <ArrowLeft className="size-3" /> 上一篇
              </span>
              <span className="text-sm font-medium group-hover:text-primary">
                {page.prev.title}
              </span>
            </SmartLink>
          ) : (
            <span />
          )}
          {page.next ? (
            <SmartLink
              href={page.next.href}
              className="group flex min-h-20 flex-col justify-center rounded-xl border p-4 text-right transition-colors hover:border-primary/40 hover:bg-muted/50 sm:items-end"
            >
              <span className="mb-1 inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                下一篇 <ArrowRight className="size-3" />
              </span>
              <span className="text-sm font-medium group-hover:text-primary">
                {page.next.title}
              </span>
            </SmartLink>
          ) : null}
        </nav>
      </article>

      <TableOfContents headings={page.headings} />
    </div>
  );
}
