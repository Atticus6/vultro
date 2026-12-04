/**
 * 全站搜索弹窗。
 *
 * 纯静态站没有搜索后端：构建期生成的每页纯文本就是索引，打开弹窗时在
 * 浏览器内存里过滤。中文按子串匹配，英文会先转小写并按空格分词。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate } from "@tanstack/react-router";
import { Search } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@vultro/ui/components/dialog";
import { Input } from "@vultro/ui/components/input";
import { cn } from "@vultro/ui/lib/utils";
import { docsData } from "../lib/content";
import { searchDocs, splitHighlight } from "../lib/search";

interface SearchContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
}

const SearchContext = createContext<SearchContextValue | null>(null);

const allPages = docsData.pageList
  .map((href) => docsData.pages[href])
  .filter((page): page is NonNullable<typeof page> => Boolean(page));

export function SearchProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((value) => !value);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <SearchContext.Provider value={{ open, setOpen }}>
      {children}
      <SearchDialog open={open} onOpenChange={setOpen} />
    </SearchContext.Provider>
  );
}

export function useSearchDialog(): SearchContextValue {
  const value = useContext(SearchContext);
  if (!value) {
    throw new Error("useSearchDialog 必须在 SearchProvider 内使用");
  }
  return value;
}

function Highlight({ text, query }: { text: string; query: string }) {
  return (
    <>
      {splitHighlight(text, query).map((part, index) =>
        part.match ? (
          <mark
            key={`${part.text}-${index}`}
            className="rounded-sm bg-primary/15 px-0.5 text-foreground"
          >
            {part.text}
          </mark>
        ) : (
          <span key={`${part.text}-${index}`}>{part.text}</span>
        ),
      )}
    </>
  );
}

function SearchDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();

  const results = useMemo(() => searchDocs(allPages, query), [query]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
      return;
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const select = useCallback(
    (href: string) => {
      onOpenChange(false);
      const url = new URL(href, window.location.href);
      void navigate({
        to: url.pathname as never,
        hash: url.hash ? url.hash.slice(1) : undefined,
      });
    },
    [navigate, onOpenChange],
  );

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => Math.min(index + 1, results.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
    } else if (event.key === "Enter") {
      const hit = results[activeIndex];
      if (hit) {
        event.preventDefault();
        select(hit.page.href);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="top-[12%] max-h-[70vh] w-[min(44rem,calc(100vw-2rem))] translate-y-0 gap-0 overflow-hidden p-0">
        <DialogHeader className="border-b px-4 py-3">
          <DialogTitle className="sr-only">搜索文档</DialogTitle>
          <div className="flex items-center gap-2">
            <Search className="size-4 shrink-0 text-muted-foreground" />
            <Input
              ref={inputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onInputKeyDown}
              placeholder="搜索文档、API 或配置项…"
              className="h-9 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
            />
            <kbd className="hidden shrink-0 rounded border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline">
              ESC
            </kbd>
          </div>
        </DialogHeader>

        <div className="max-h-[52vh] overflow-y-auto p-2">
          {query.trim() === "" ? (
            <div className="px-3 py-6 text-sm text-muted-foreground">
              <p className="mb-2 font-medium text-foreground">快速开始</p>
              <div className="flex flex-wrap gap-2">
                {allPages.slice(0, 6).map((page) => (
                  <button
                    key={page.href}
                    type="button"
                    onClick={() => select(page.href)}
                    className="rounded-full border px-3 py-1 text-xs transition-colors hover:bg-muted"
                  >
                    {page.title}
                  </button>
                ))}
              </div>
            </div>
          ) : results.length === 0 ? (
            <div className="px-3 py-8 text-center text-sm text-muted-foreground">
              没有找到与「{query}」相关的内容。
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {results.map((hit, index) => (
                <button
                  key={hit.page.href}
                  type="button"
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => select(hit.page.href)}
                  className={cn(
                    "flex flex-col gap-1 rounded-lg px-3 py-2 text-left transition-colors",
                    index === activeIndex ? "bg-muted" : "hover:bg-muted/60",
                  )}
                >
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <Highlight text={hit.page.title} query={query} />
                    <span className="text-[11px] font-normal text-muted-foreground">
                      {hit.page.sectionTitle}
                    </span>
                  </span>
                  <span className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    <Highlight text={hit.snippet} query={query} />
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t px-4 py-2 text-[11px] text-muted-foreground">
          <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
          <span>{results.length > 0 ? `${results.length} 个结果` : ""}</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 头部 / 侧边栏共用的搜索触发按钮。 */
export function SearchButton({
  className,
  compact = false,
}: {
  className?: string;
  compact?: boolean;
}) {
  const { setOpen } = useSearchDialog();

  if (compact) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="搜索文档"
        className={cn(
          "inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
          className,
        )}
      >
        <Search className="size-4" />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => setOpen(true)}
      className={cn(
        "inline-flex h-8 items-center gap-2 rounded-lg border bg-background px-2.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
        className,
      )}
    >
      <Search className="size-3.5" />
      <span>搜索文档</span>
      <kbd className="ml-auto hidden rounded border bg-muted px-1 py-0.5 text-[10px] sm:inline">
        ⌘K
      </kbd>
    </button>
  );
}
