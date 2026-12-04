/**
 * 文档页整体布局。
 *
 * 桌面端：固定顶栏 + 左侧分区/页面目录 + 正文 + 右侧本页目录。
 * 移动端：顶栏菜单按钮打开 Sheet 侧边栏，正文单列。
 */

import { useState, type ReactNode } from "react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@vultro/ui/components/sheet";
import type { DocPage } from "../../content/types";
import { getSectionForPage } from "../lib/content";
import { DocsHeader } from "./docs-header";
import { DocsSidebar } from "./docs-sidebar";

export function DocsLayout({ page, children }: { page: DocPage; children: ReactNode }) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const section = getSectionForPage(page);

  return (
    <div className="min-h-screen bg-background">
      <DocsHeader onOpenMenu={() => setSidebarOpen(true)} />

      <Sheet open={sidebarOpen} onOpenChange={setSidebarOpen}>
        <SheetContent side="left" className="w-[310px] p-0">
          <SheetHeader className="sr-only">
            <SheetTitle>文档导航</SheetTitle>
          </SheetHeader>
          {section ? (
            <DocsSidebar
              section={section}
              currentHref={page.href}
              onNavigate={() => setSidebarOpen(false)}
            />
          ) : null}
        </SheetContent>
      </Sheet>

      <div className="mx-auto flex w-full max-w-[1440px]">
        <aside className="sticky top-14 hidden h-[calc(100vh-3.5rem)] w-[290px] shrink-0 overflow-y-auto border-r lg:block">
          {section ? <DocsSidebar section={section} currentHref={page.href} /> : null}
        </aside>
        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </div>
  );
}
