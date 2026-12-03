import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import {
  Braces,
  FileJson,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import { Badge } from "@vultro/ui/components/badge";
import { Checkbox } from "@vultro/ui/components/checkbox";
import { Button } from "@vultro/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@vultro/ui/components/dialog";
import { Input } from "@vultro/ui/components/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vultro/ui/components/table";
import { EmptyState, PageBody, PageHeader } from "@/components/app-shell";
import { ComponentSelector } from "@/components/component-selector";
import { JsonBlock, PageSkeleton } from "@/components/ui-kit";
import { fetchJsonSchemas } from "@/lib/api";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import { parseActiveSchema, type SchemaTable } from "@/lib/system-types";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Schema 页。
 *
 * 官方 dashboard 的 Schema 页是图形视图：每个表一个节点，字段里引用其他
 * 表（`Id<"table">`）时连线。这里用固定网格 + SVG 曲线实现同样的信息结构，
 * 不引入图形库；也可以切换到 List 视图逐表查看 validator。
 *
 * schema 来自 `_system/frontend/getSchemas`（实时），`/api/json_schemas`
 * 用于对照官方兼容接口的 validator。
 */
export const Route = createFileRoute("/schema")({
  component: SchemaPage,
});

/** 把 validator JSON 压成一行可读的类型名。 */
function typeLabel(validator: unknown): string {
  if (!validator || typeof validator !== "object") return "any";
  const value = validator as {
    type?: string;
    value?: unknown;
    tableName?: string;
  };
  switch (value.type) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "bigint":
      return "int64";
    case "boolean":
      return "boolean";
    case "bytes":
      return "bytes";
    case "null":
      return "null";
    case "any":
      return "any";
    case "id":
      return `Id<${value.tableName || "?"}>`;
    case "literal":
      return JSON.stringify(value.value);
    case "array":
      return `${typeLabel(value.value)}[]`;
    case "record": {
      const record = value as { values?: unknown; value?: { values?: unknown } };
      return `Record<string, ${typeLabel(record.values ?? record.value?.values)}>`;
    }
    case "union": {
      const members = Array.isArray(value.value) ? value.value : [];
      return members.map(typeLabel).join(" | ");
    }
    case "object": {
      const fields = value.value;
      if (fields && typeof fields === "object" && !Array.isArray(fields)) {
        const names = Object.keys(fields);
        return names.length ? `{ ${names.join(", ")} }` : "{}";
      }
      return "object";
    }
    default:
      return value.type ?? "any";
  }
}

interface SchemaField {
  name: string;
  type: string;
  optional: boolean;
  raw: unknown;
}

function fieldsOf(documentType: unknown): SchemaField[] {
  if (!documentType || typeof documentType !== "object") return [];
  const value = documentType as { type?: string; value?: unknown };
  if (value.type !== "object" || !value.value || typeof value.value !== "object") {
    return [];
  }
  return Object.entries(value.value as Record<string, unknown>).map(([name, field]) => {
    const entry = field as { fieldType?: unknown; optional?: boolean };
    return {
      name,
      type: typeLabel(entry.fieldType),
      optional: entry.optional === true,
      raw: entry.fieldType,
    };
  });
}

function referenceTable(field: SchemaField): string | null {
  if (!field.raw || typeof field.raw !== "object") return null;
  const raw = field.raw as { type?: string; tableName?: string };
  return raw.type === "id" && raw.tableName ? raw.tableName : null;
}

interface Node {
  table: SchemaTable;
  fields: SchemaField[];
  x: number;
  y: number;
}

const CARD_WIDTH = 260;
const CARD_HEIGHT = 200;
const COL_GAP = 70;
const ROW_GAP = 70;
const COLUMNS = 3;

function SchemaPage() {
  const { target } = useDeployment();
  const [search, setSearch] = useState("");
  const [componentId, setComponentId] = useState("");
  const [view, setView] = useState<"graph" | "list">("graph");
  const [zoom, setZoom] = useState(1);
  const [autoGroup, setAutoGroup] = useState(true);
  const [schemaFileOpen, setSchemaFileOpen] = useState(false);

  const schemaResponse = useSystemQuery<{ active?: string }>(
    "_system/frontend/getSchemas:default",
    { componentId: componentId || undefined },
  );
  const schema = useMemo(
    () => parseActiveSchema(schemaResponse?.active),
    [schemaResponse?.active],
  );

  const jsonSchemas = useAsyncResource(
    () => fetchJsonSchemas(target!),
    [target?.url, target?.adminKey],
  );

  const filteredTables = useMemo(() => {
    const query = search.trim().toLowerCase();
    const tables = schema?.tables ?? [];
    if (!query) return tables;
    return tables.filter((table) => {
      if (table.tableName.toLowerCase().includes(query)) return true;
      if (
        table.indexes.some((index) => index.indexDescriptor.toLowerCase().includes(query))
      ) {
        return true;
      }
      return fieldsOf(table.documentType).some((field) =>
        field.name.toLowerCase().includes(query),
      );
    });
  }, [schema?.tables, search]);

  const graph = useMemo(() => {
    const columns = autoGroup ? COLUMNS : 2;
    const nodes: Node[] = filteredTables.map((table, index) => ({
      table,
      fields: fieldsOf(table.documentType),
      x: (index % columns) * (CARD_WIDTH + COL_GAP),
      y: Math.floor(index / columns) * (CARD_HEIGHT + ROW_GAP),
    }));
    const positions = new Map(nodes.map((node) => [node.table.tableName, node]));
    const edges: Array<{ from: Node; to: Node; field: string }> = [];
    for (const node of nodes) {
      for (const field of node.fields) {
        const targetTable = referenceTable(field);
        const to = targetTable ? positions.get(targetTable) : undefined;
        if (to) edges.push({ from: node, to, field: field.name });
      }
    }
    const rows = Math.max(1, Math.ceil(nodes.length / columns));
    return {
      nodes,
      edges,
      width: columns * CARD_WIDTH + (columns - 1) * COL_GAP,
      height: rows * CARD_HEIGHT + (rows - 1) * ROW_GAP,
    };
  }, [filteredTables, autoGroup]);

  if (!schema) return <PageSkeleton />;

  return (
    <>
      <PageHeader
        icon={Braces}
        title="Schema"
        description="convex/schema.ts 生成的表、字段、索引与引用关系"
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => setSchemaFileOpen(true)}>
              <FileJson />
              View schema file
            </Button>
            <Button variant="outline" size="sm" onClick={jsonSchemas.reload}>
              <RefreshCw />
              刷新
            </Button>
          </>
        }
      />
      <PageBody>
        <div className="flex flex-wrap items-center gap-2">
          <ComponentSelector
            value={componentId}
            onChange={setComponentId}
            className="w-56"
          />
          <div className="relative w-full sm:w-72">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-8 pl-7"
              placeholder="Search tables, fields, indexes..."
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <Badge variant={schema.schemaValidation ? "secondary" : "outline"}>
            schema validation: {schema.schemaValidation ? "on" : "off"}
          </Badge>
          <Badge variant="outline">{filteredTables.length} tables</Badge>
          <Badge variant="outline">
            {filteredTables.reduce((sum, table) => sum + table.indexes.length, 0)} indexes
          </Badge>
          <div className="ml-auto flex items-center gap-1">
            <Button
              variant={view === "graph" ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setView("graph")}
            >
              Graph
            </Button>
            <Button
              variant={view === "list" ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setView("list")}
            >
              List
            </Button>
          </div>
        </div>

        {jsonSchemas.error ? (
          <p className="text-sm text-destructive">
            读取 /api/json_schemas 失败：{jsonSchemas.error.message}
          </p>
        ) : null}

        {filteredTables.length === 0 ? (
          <EmptyState
            icon={Braces}
            title={search ? "没有匹配的表" : "没有表"}
            description={
              search
                ? "调整搜索关键词。"
                : "在 convex/schema.ts 里定义表后，这里会显示字段与索引。"
            }
          />
        ) : view === "graph" ? (
          <div
            className="thin-scrollbar relative overflow-auto rounded-xl border border-border bg-card p-4"
            style={{
              backgroundImage:
                "radial-gradient(circle, var(--border) 1px, transparent 1px)",
              backgroundSize: "20px 20px",
            }}
          >
            <div
              style={{
                width: graph.width * zoom,
                height: Math.max(graph.height, CARD_HEIGHT) * zoom,
              }}
            >
              <div
                className="relative"
                style={{
                  width: graph.width,
                  height: Math.max(graph.height, CARD_HEIGHT),
                  transform: `scale(${zoom})`,
                  transformOrigin: "top left",
                }}
              >
                <svg
                  className="pointer-events-none absolute inset-0"
                  width={graph.width}
                  height={Math.max(graph.height, CARD_HEIGHT)}
                  aria-hidden
                >
                  {graph.edges.map((edge, index) => {
                    const x1 = edge.from.x + CARD_WIDTH - 8;
                    const y1 = edge.from.y + 54;
                    const x2 = edge.to.x + 8;
                    const y2 = edge.to.y + 54;
                    const mid = (x1 + x2) / 2;
                    return (
                      <path
                        key={`${edge.from.table.tableName}-${edge.field}-${index}`}
                        d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`}
                        fill="none"
                        stroke="var(--border)"
                        strokeWidth="1.5"
                        markerEnd="url(#schema-arrow)"
                      />
                    );
                  })}
                  <defs>
                    <marker
                      id="schema-arrow"
                      viewBox="0 0 8 8"
                      refX="6"
                      refY="4"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M0,0 L8,4 L0,8 z" fill="var(--border)" />
                    </marker>
                  </defs>
                </svg>
                {graph.nodes.map((node) => (
                  <div
                    key={node.table.tableName}
                    className="absolute flex flex-col gap-1 overflow-hidden rounded-lg border border-border bg-background p-3 shadow-sm"
                    style={{
                      left: node.x,
                      top: node.y,
                      width: CARD_WIDTH,
                      height: CARD_HEIGHT,
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-xs font-semibold">
                        {node.table.tableName}
                      </span>
                      <Badge variant="outline">{node.fields.length} fields</Badge>
                    </div>
                    <div className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
                      {node.fields.map((field) => (
                        <div
                          key={field.name}
                          className="flex items-center justify-between gap-2 text-[11px]"
                        >
                          <span className="font-mono">{field.name}</span>
                          <span
                            className="truncate text-muted-foreground"
                            title={field.type}
                          >
                            {field.type}
                          </span>
                        </div>
                      ))}
                      {node.fields.length === 0 ? (
                        <span className="text-[11px] text-muted-foreground">
                          自由文档（无 schema）
                        </span>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {node.table.indexes.slice(0, 3).map((index) => (
                        <Badge key={index.indexDescriptor} variant="outline">
                          {index.indexDescriptor}
                        </Badge>
                      ))}
                      {node.table.indexes.length > 3 ? (
                        <Badge variant="outline">+{node.table.indexes.length - 3}</Badge>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <div className="sticky bottom-0 left-0 z-10 mt-2 flex w-fit items-center gap-1 rounded-lg border border-border bg-background/95 p-1 shadow-sm">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Zoom out"
                title="Zoom out"
                onClick={() => setZoom((value) => Math.max(0.4, value - 0.1))}
              >
                <Minus />
              </Button>
              <span className="w-12 text-center text-xs tabular-nums">
                {Math.round(zoom * 100)}%
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Zoom in"
                title="Zoom in"
                onClick={() => setZoom((value) => Math.min(1.6, value + 0.1))}
              >
                <Plus />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Fit to view"
                title="Fit to view"
                onClick={() => setZoom(0.8)}
              >
                <Search />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Reset zoom"
                title="Reset zoom"
                onClick={() => setZoom(1)}
              >
                <RotateCcw />
              </Button>
              <label className="ml-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Checkbox
                  checked={autoGroup}
                  onCheckedChange={(checked: boolean) => setAutoGroup(checked)}
                />
                Automatic grouping
              </label>
            </div>
          </div>
        ) : (
          <div className="grid gap-4 xl:grid-cols-2">
            {filteredTables.map((table) => {
              const tableFields = fieldsOf(table.documentType);
              return (
                <div
                  key={table.tableName}
                  className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-mono text-sm font-semibold">{table.tableName}</h3>
                    <Badge variant="outline">{tableFields.length} fields</Badge>
                  </div>
                  {tableFields.length ? (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Field</TableHead>
                          <TableHead>Type</TableHead>
                          <TableHead>Optional</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {tableFields.map((field) => (
                          <TableRow key={field.name}>
                            <TableCell className="font-mono text-xs">
                              {field.name}
                            </TableCell>
                            <TableCell className="max-w-72 truncate font-mono text-xs text-muted-foreground">
                              {field.type}
                            </TableCell>
                            <TableCell className="text-xs">
                              {field.optional ? "yes" : "no"}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      这张表没有声明 schema（自由文档）。
                    </p>
                  )}
                  <div className="flex flex-wrap gap-1">
                    {table.indexes.map((index) => (
                      <Badge key={index.indexDescriptor} variant="outline">
                        {index.indexDescriptor}: {index.fields.join(", ")}
                      </Badge>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </PageBody>

      <Dialog open={schemaFileOpen} onOpenChange={setSchemaFileOpen}>
        <DialogContent className="w-[min(56rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>Schema file</DialogTitle>
            <DialogDescription>
              `getSchemas` 返回的 active schema；等同于部署从 convex/schema.ts
              注册的表定义。
            </DialogDescription>
          </DialogHeader>
          <JsonBlock value={schema} maxHeight="60vh" />
          <DialogFooter>
            <Button variant="outline" onClick={() => setSchemaFileOpen(false)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
