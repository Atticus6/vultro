/** 文档页顶栏（移动端菜单 + 搜索 + 主题 + GitHub）。 */
import { Menu } from "lucide-react";
import { Button, buttonVariants } from "@vultro/ui/components/button";
import { cn } from "@vultro/ui/lib/utils";
import { githubUrl } from "../lib/content";
import { GithubIcon } from "./github-icon";
import { Logo } from "./logo";
import { SearchButton } from "./search-provider";
import { ThemeToggle } from "./theme-toggle";

export function DocsHeader({ onOpenMenu }: { onOpenMenu: () => void }) {
  return (
    <header className="sticky top-0 z-40 h-14 border-b bg-background/85 backdrop-blur supports-backdrop-filter:bg-background/70">
      <div className="flex h-full items-center gap-2 px-3 sm:px-4">
        <Button
          variant="ghost"
          size="icon-sm"
          className="lg:hidden"
          onClick={onOpenMenu}
          aria-label="打开文档目录"
        >
          <Menu />
        </Button>
        <Logo />
        <span className="ml-1 hidden rounded-full border px-2 py-0.5 text-[10px] text-muted-foreground md:inline">
          中文文档
        </span>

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
        </div>
      </div>
    </header>
  );
}
