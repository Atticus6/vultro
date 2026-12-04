/**
 * 首页顶栏。
 *
 * 文档页使用自己的侧边栏布局（DocsLayout），这个组件只服务首页与 404。
 */
import { BookOpen } from "lucide-react";
import { buttonVariants } from "@vultro/ui/components/button";
import { cn } from "@vultro/ui/lib/utils";
import { githubUrl } from "../lib/content";
import { GithubIcon } from "./github-icon";
import { Logo } from "./logo";
import { SearchButton } from "./search-provider";
import { SmartLink } from "./smart-link";
import { ThemeToggle } from "./theme-toggle";

const links = [
  { href: "/docs", label: "文档" },
  { href: "/docs/architecture", label: "架构" },
  { href: "/docs/compatibility", label: "兼容性" },
];

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-40 border-b bg-background/85 backdrop-blur supports-backdrop-filter:bg-background/70">
      <div className="mx-auto flex h-14 w-full max-w-6xl items-center gap-4 px-4 sm:px-6">
        <Logo />
        <nav className="ml-2 hidden items-center gap-1 md:flex">
          {links.map((link) => (
            <SmartLink
              key={link.href}
              href={link.href}
              className="rounded-md px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              {link.label}
            </SmartLink>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1.5">
          <SearchButton className="hidden sm:inline-flex" />
          <SearchButton compact className="sm:hidden" />
          <ThemeToggle />
          <a
            href={githubUrl}
            target="_blank"
            rel="noreferrer noopener"
            aria-label="GitHub"
            className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }))}
          >
            <GithubIcon className="size-4" />
          </a>
          <SmartLink
            href="/docs"
            aria-label="打开文档"
            className={cn(
              "inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground md:hidden",
            )}
          >
            <BookOpen className="size-4" />
          </SmartLink>
        </div>
      </div>
    </header>
  );
}
