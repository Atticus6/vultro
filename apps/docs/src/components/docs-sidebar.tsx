/**
 * 文档侧边栏。
 *
 * 只展示当前分区：切换运行时用顶部 SectionPicker，侧边栏保持专注。
 * 这个组件同时被桌面固定侧栏和移动端 Sheet 复用。
 */

import { ArrowUpRight, FileText } from "lucide-react";
import { cn } from "@vultro/ui/lib/utils";
import { githubUrl } from "../lib/content";
import type { NavSection } from "../../content/types";
import { GithubIcon } from "./github-icon";
import { SectionPicker } from "./section-picker";
import { SmartLink } from "./smart-link";

export function DocsSidebar({
  section,
  currentHref,
  onNavigate,
}: {
  section: NavSection;
  currentHref: string;
  onNavigate?: () => void;
}) {
  return (
    <div className="flex h-full flex-col gap-4 p-4">
      <SectionPicker sectionId={section.id} />

      <nav className="flex-1 space-y-5" aria-label="文档目录">
        {section.groups.map((group, index) => (
          <div key={group.title ?? `group-${index}`} className="space-y-1">
            {group.title ? (
              <p className="px-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {group.title}
              </p>
            ) : null}
            <ul className="space-y-0.5">
              {group.pages.map((page) => {
                const active = page.href === currentHref;
                return (
                  <li key={page.href}>
                    <SmartLink
                      href={page.href}
                      onClick={onNavigate}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "group flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors",
                        active
                          ? "bg-primary/10 font-medium text-primary"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      <FileText
                        className={cn(
                          "size-3.5 shrink-0",
                          active ? "text-primary" : "text-muted-foreground/70",
                        )}
                      />
                      <span className="truncate">{page.title}</span>
                    </SmartLink>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className="mt-auto space-y-2 border-t pt-3">
        <SmartLink
          href="/"
          className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          返回首页
          <ArrowUpRight className="size-3" />
        </SmartLink>
        <a
          href={githubUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <GithubIcon className="size-3.5" />
          GitHub 仓库
        </a>
        <p className="px-2 text-[10px] text-muted-foreground/70">
          Vite + React + TanStack Router · SSG
        </p>
      </div>
    </div>
  );
}
