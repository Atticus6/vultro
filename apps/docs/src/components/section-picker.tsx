/**
 * 文档分区选择器（左侧顶部的「总览 / 核心 / Cloudflare / Bun / Node / 工具」）。
 *
 * 交互参考常见文档站的 Framework 下拉：按钮显示当前分区，点开后列出全部分区
 * 及其一句话说明；选择后跳到该分区的第一页。
 */

import { useEffect, useRef, useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { cn } from "@vultro/ui/lib/utils";
import { docsData } from "../lib/content";
import { SectionIcon } from "./icons";
import { SmartLink } from "./smart-link";

export function SectionPicker({ sectionId }: { sectionId: string }) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const current =
    docsData.sections.find((section) => section.id === sectionId) ?? docsData.sections[0];

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!current) return null;

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 rounded-xl border bg-muted/40 p-2 text-left transition-colors hover:bg-muted"
      >
        <span className="grid size-8 shrink-0 place-items-center rounded-lg border bg-background text-primary">
          <SectionIcon name={current.icon} className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{current.title}</span>
          <span className="block truncate text-[11px] text-muted-foreground">
            {current.description}
          </span>
        </span>
        <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
      </button>

      {open ? (
        <div
          role="listbox"
          className="absolute inset-x-0 top-[calc(100%+0.375rem)] z-50 max-h-[70vh] overflow-y-auto rounded-xl border bg-popover p-1.5 shadow-xl"
        >
          {docsData.sections.map((section) => {
            const firstPage = section.groups[0]?.pages[0];
            if (!firstPage) return null;
            const active = section.id === current.id;
            return (
              <SmartLink
                key={section.id}
                href={firstPage.href}
                role="option"
                aria-selected={active}
                onClick={() => setOpen(false)}
                className={cn(
                  "flex items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted",
                  active && "bg-muted/70",
                )}
              >
                <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md border bg-background text-muted-foreground">
                  <SectionIcon name={section.icon} className="size-3.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-sm font-medium">
                    {section.title}
                    {active ? <Check className="size-3.5 text-primary" /> : null}
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-muted-foreground">
                    {section.description}
                  </span>
                </span>
              </SmartLink>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
