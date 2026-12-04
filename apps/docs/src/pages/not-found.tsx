/** 404 页面。 */
import { ArrowLeft, Search } from "lucide-react";
import { buttonVariants } from "@vultro/ui/components/button";
import { siteName } from "../lib/content";
import { useDocumentMeta } from "../lib/use-document-meta";
import { SiteHeader } from "../components/site-header";
import { SmartLink } from "../components/smart-link";

export function NotFoundPage() {
  useDocumentMeta(
    `页面不存在 | ${siteName} 文档`,
    "没有找到这个页面，可能链接已经过期。",
  );

  return (
    <div className="min-h-screen bg-background">
      <SiteHeader />
      <main className="mx-auto flex min-h-[70vh] w-full max-w-3xl flex-col items-center justify-center px-6 text-center">
        <p className="font-mono text-sm text-primary">404</p>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">
          这个页面不存在
        </h1>
        <p className="mt-3 max-w-md text-sm leading-relaxed text-muted-foreground">
          链接可能已经过期，或者文档已经移动到新的分区。可以回到总览，或者按{" "}
          <kbd className="rounded border bg-muted px-1.5 py-0.5 text-[11px]">⌘K</kbd>{" "}
          搜索。
        </p>
        <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
          <SmartLink href="/docs" className={buttonVariants()}>
            <ArrowLeft />
            返回文档
          </SmartLink>
          <SmartLink href="/" className={buttonVariants({ variant: "outline" })}>
            回到首页
          </SmartLink>
        </div>
        <div className="mt-10 inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs text-muted-foreground">
          <Search className="size-3.5" />
          试试搜索「事务」「Cloudflare」「组件」
        </div>
      </main>
    </div>
  );
}
