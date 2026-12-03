import { createFileRoute } from "@tanstack/react-router";
import { Trash2 } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { useSystemQuery } from "@/lib/deployment";

/**
 * Settings → Components。
 *
 * 官方卡片：说明文字（convex.config.ts + Learn more）+ 组件路径列表 +
 * 禁用 Delete。Vultro 的组件在构建期挂载，dashboard 不支持动态卸载。
 */
export const Route = createFileRoute("/settings/components")({
  component: ComponentsSettings,
});

interface ComponentInfo {
  id: string;
  name: string;
  path: string;
}

function ComponentsSettings() {
  const components = useSystemQuery<ComponentInfo[]>("_system/frontend/components:list");

  return (
    <section className="rounded-xl border border-border bg-card p-6">
      <h3 className="text-lg font-semibold">Components</h3>
      <p className="mt-2 max-w-prose text-sm text-muted-foreground">
        This page lists all of the components that are configured in your project&apos;s{" "}
        <code className="font-mono">convex.config.ts</code> file. You may delete
        components that have been unmounted.{" "}
        <a
          className="text-primary underline-offset-4 hover:underline"
          href="https://docs.convex.dev/components"
          target="_blank"
          rel="noreferrer"
        >
          Learn more
        </a>
      </p>
      <div className="mt-4 flex flex-col">
        {(components ?? []).map((component) => (
          <div
            key={component.id}
            className="flex items-center justify-between gap-3 border-b border-border py-3 last:border-b-0"
          >
            <span className="font-mono text-sm">{component.path}</span>
            <Button
              variant="ghost"
              size="sm"
              className="text-destructive opacity-60"
              disabled
              title="Components are mounted at build time; delete them from convex.config.ts."
            >
              <Trash2 />
              Delete
            </Button>
          </div>
        ))}
        {components && components.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No components configured.
          </p>
        ) : null}
      </div>
    </section>
  );
}
