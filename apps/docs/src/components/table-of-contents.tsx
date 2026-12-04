/** 右侧「本页目录」。 */
import { cn } from "@vultro/ui/lib/utils";
import type { DocHeading } from "../../content/types";
import { useActiveHeading } from "../lib/use-active-heading";

export function TableOfContents({ headings }: { headings: DocHeading[] }) {
  const active = useActiveHeading(headings.map((heading) => heading.id));

  if (headings.length === 0) return null;

  return (
    <aside className="hidden w-[220px] shrink-0 xl:block" aria-label="本页目录">
      <div className="sticky top-20 max-h-[calc(100vh-6rem)] overflow-y-auto pb-8">
        <p className="mb-3 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          本页目录
        </p>
        <ul className="space-y-0.5 border-l">
          {headings.map((heading) => {
            const isActive = heading.id === active;
            return (
              <li key={heading.id}>
                <a
                  href={`#${heading.id}`}
                  className={cn(
                    "-ml-px block border-l py-1 text-[12.5px] leading-relaxed transition-colors",
                    heading.depth === 3 ? "pl-5" : "pl-3",
                    isActive
                      ? "border-primary font-medium text-primary"
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  {heading.text}
                </a>
              </li>
            );
          })}
        </ul>
        <a
          href="#top"
          className="mt-4 inline-block pl-3 text-[11px] text-muted-foreground hover:text-foreground"
        >
          回到顶部 ↑
        </a>
      </div>
    </aside>
  );
}
