import { createFileRoute } from "@tanstack/react-router";
import { Boxes } from "lucide-react";
import { Badge } from "@vultro/ui/components/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vultro/ui/components/table";
import { EmptyState } from "@/components/app-shell";
import { JsonBlock } from "@/components/ui-kit";
import { useSystemQuery } from "@/lib/deployment";

/**
 * Settings → Components。
 *
 * 列出 `convex/convex.config.ts` 挂载的组件及其路径。组件运行时是独立的
 * schema / 表命名空间；这里只展示挂载信息，具体表可以在 Data 页的
 * 组件前缀下查看。
 */
export const Route = createFileRoute("/settings/components")({
  component: ComponentsSettings,
});

interface ComponentInfo {
  id: string;
  name: string;
  path: string;
  state: string;
  args: Record<string, unknown>;
}

function ComponentsSettings() {
  const components = useSystemQuery<ComponentInfo[]>("_system/frontend/components:list");

  if (!components) {
    return <div className="h-24 animate-pulse rounded-xl bg-muted" />;
  }

  if (components.length === 0) {
    return (
      <EmptyState
        icon={Boxes}
        title="没有挂载组件"
        description="在 convex/convex.config.ts 里 use() 一个组件后，这里会显示它的路径与状态。"
      />
    );
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Path</TableHead>
            <TableHead>Name</TableHead>
            <TableHead>State</TableHead>
            <TableHead>Args</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {components.map((component) => (
            <TableRow key={component.id}>
              <TableCell className="font-mono text-xs">{component.path}</TableCell>
              <TableCell className="text-xs">{component.name}</TableCell>
              <TableCell>
                <Badge variant={component.state === "active" ? "secondary" : "outline"}>
                  {component.state}
                </Badge>
              </TableCell>
              <TableCell className="max-w-64">
                {Object.keys(component.args ?? {}).length > 0 ? (
                  <JsonBlock value={component.args} maxHeight="8rem" />
                ) : (
                  <span className="text-xs text-muted-foreground">—</span>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
