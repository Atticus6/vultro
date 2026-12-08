import { useEffect, useMemo, useRef, useState } from "react";
import { Boxes, Check, ChevronDown, Search } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { Input } from "@vultro/ui/components/input";
import { useSystemQuery } from "@/lib/deployment";
import { useI18n } from "@/lib/i18n";
import { cn } from "@vultro/ui/lib/utils";

/**
 * Component selector from the official dashboard.
 *
 * The component list comes from `_system/frontend/components:list` and includes nested
 * component paths (`counter` / `counter.notes`). An empty string means the app; the Data /
 * Schema system UDFs hand `componentId` to the core's `systemComponentTarget`, which
 * switches to that component's runtime.
 */
interface ComponentInfo {
  id: string;
  path: string;
  name: string;
}

export function ComponentSelector({
  value,
  onChange,
  className,
}: {
  /** Component path; an empty string means the app. */
  value: string;
  onChange: (componentId: string) => void;
  className?: string;
}) {
  const components = useSystemQuery<ComponentInfo[]>("_system/frontend/components:list");
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) {
        setOpen(false);
      }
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

  const options = useMemo(() => {
    const query = search.trim().toLowerCase();
    const list = [
      { id: "", label: t("component.app") },
      ...(components ?? []).map((component) => ({
        id: component.path,
        label: component.path,
      })),
    ];
    return query ? list.filter((item) => item.label.toLowerCase().includes(query)) : list;
  }, [components, search, t]);

  function choose(componentId: string) {
    onChange(componentId);
    setOpen(false);
    setSearch("");
  }

  return (
    <div ref={root} className={cn("relative", className)}>
      <Button
        variant="outline"
        size="sm"
        className="w-full justify-between"
        onClick={() => setOpen((current) => !current)}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Boxes className="size-3.5 shrink-0" />
          <span className="truncate">
            {t("component.label")}{" "}
            <span className="font-mono">{value || t("component.app")}</span>
          </span>
        </span>
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      </Button>

      {open ? (
        <div className="absolute top-full left-0 z-50 mt-1 flex w-64 flex-col gap-1 rounded-lg border border-border bg-popover p-2 text-popover-foreground">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              className="h-8 pl-7"
              placeholder={t("component.searchPlaceholder")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <div className="flex max-h-64 flex-col overflow-y-auto">
            {options.map((option) => (
              <button
                key={option.id || "app"}
                type="button"
                onClick={() => choose(option.id)}
                className={cn(
                  "flex items-center justify-between gap-2 rounded py-1.5 pr-2 text-left font-mono text-xs hover:bg-muted",
                  option.id === value ? "bg-muted font-medium" : "",
                )}
                style={{
                  paddingLeft: 8 + Math.max(0, option.id.split(".").length - 1) * 12,
                }}
              >
                <span className="truncate">{option.label}</span>
                {option.id === value ? <Check className="size-3.5" /> : null}
              </button>
            ))}
            {options.length === 0 ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">
                {t("component.noMatch")}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
