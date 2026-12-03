import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Braces, FileJson } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@vultro/ui/components/dialog";
import { EmptyState, PageBody, PageHeader } from "@/components/app-shell";
import { ComponentSelector } from "@/components/component-selector";
import {
  SchemaGraph,
  type SchemaFieldData,
  type SchemaGraphData,
  type SchemaIndexData,
} from "@/components/schema-graph";
import { JsonBlock, PageSkeleton } from "@/components/ui-kit";
import { fetchJsonSchemas } from "@/lib/api";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import { parseActiveSchema, type SchemaTable } from "@/lib/system-types";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Schema 页。
 *
 * 与官方 dashboard 一致：React Flow 画布 + 可拖动表节点 + `Id<"table">`
 * 连线 + MiniMap + 缩放 / Fit / Reset + Automatic grouping + 搜索高亮 +
 * 点击节点侧栏 + View schema file。
 */
export const Route = createFileRoute("/schema")({
  component: SchemaPage,
});

function typeLabel(validator: unknown): string {
  if (!validator || typeof validator !== "object") return "any";
  const value = validator as { type?: string; value?: unknown; tableName?: string };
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

function fieldsOf(documentType: unknown): Array<SchemaFieldData & { raw: unknown }> {
  if (!documentType || typeof documentType !== "object") return [];
  const value = documentType as { type?: string; value?: unknown };
  if (value.type !== "object" || !value.value || typeof value.value !== "object") {
    return [];
  }
  return Object.entries(value.value as Record<string, unknown>).map(([name, field]) => {
    const entry = field as {
      fieldType?: unknown;
      optional?: boolean;
      description?: unknown;
    };
    return {
      name,
      type: typeLabel(entry.fieldType),
      optional: entry.optional === true,
      description: typeof entry.description === "string" ? entry.description : undefined,
      raw: entry.fieldType,
    };
  });
}

function referenceTable(field: { raw: unknown }): string | null {
  if (!field.raw || typeof field.raw !== "object") return null;
  const raw = field.raw as { type?: string; tableName?: string };
  return raw.type === "id" && raw.tableName ? raw.tableName : null;
}

function indexesOf(table: SchemaTable): SchemaIndexData[] {
  const result: SchemaIndexData[] = table.indexes.map((index) => ({
    name: index.indexDescriptor,
    fields: index.fields,
    kind: "index",
  }));
  for (const index of table.searchIndexes ?? []) {
    const entry = index as {
      indexDescriptor?: string;
      searchField?: string;
      filterFields?: string[];
    };
    if (!entry.indexDescriptor) continue;
    result.push({
      name: entry.indexDescriptor,
      fields: [
        ...(entry.searchField ? [entry.searchField] : []),
        ...(entry.filterFields ?? []),
      ],
      kind: "search",
    });
  }
  for (const index of table.vectorIndexes ?? []) {
    const entry = index as {
      indexDescriptor?: string;
      vectorField?: string;
      filterFields?: string[];
    };
    if (!entry.indexDescriptor) continue;
    result.push({
      name: entry.indexDescriptor,
      fields: [
        ...(entry.vectorField ? [entry.vectorField] : []),
        ...(entry.filterFields ?? []),
      ],
      kind: "vector",
    });
  }
  return result;
}

function SchemaPage() {
  const { target } = useDeployment();
  const [componentId, setComponentId] = useState("");
  const [search, setSearch] = useState("");
  const [selectedTable, setSelectedTable] = useState("");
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

  const graph = useMemo<SchemaGraphData>(() => {
    const tables = schema?.tables ?? [];
    const tableNames = new Set(tables.map((table) => table.tableName));
    const nodes = tables.map((table) => {
      const fields = fieldsOf(table.documentType);
      return {
        table: table.tableName,
        fields: fields.map(({ name, type, optional, title, description }) => ({
          name,
          type,
          optional,
          title,
          description,
        })),
        indexes: indexesOf(table),
        references: fields
          .map((field) => ({ field: field.name, target: referenceTable(field) }))
          .filter(
            (entry): entry is { field: string; target: string } =>
              entry.target !== null && tableNames.has(entry.target),
          ),
      };
    });
    return {
      tables: nodes.map(({ references: _references, ...table }) => table),
      edges: nodes.flatMap((table) =>
        table.references.map((reference) => ({
          id: `${table.table}.${reference.field}->${reference.target}`,
          source: table.table,
          target: reference.target,
          field: reference.field,
        })),
      ),
    };
  }, [schema]);

  if (!schema) return <PageSkeleton />;

  return (
    <>
      <PageHeader
        title="Schema"
        actions={
          <>
            <ComponentSelector
              value={componentId}
              onChange={(next) => {
                setComponentId(next);
                setSelectedTable("");
              }}
              className="w-56"
            />
            <Button variant="outline" size="sm" onClick={() => setSchemaFileOpen(true)}>
              <FileJson />
              View schema file
            </Button>
          </>
        }
      />
      <PageBody>
        {graph.tables.length === 0 ? (
          <EmptyState
            icon={Braces}
            title="This deployment doesn't have any tables"
            description="Create a table and add a convex/schema.ts to see your tables and the relationships between them."
          />
        ) : (
          <div className="h-[calc(100dvh-12rem)] min-h-[480px]">
            <SchemaGraph
              key={`${componentId || "app"}-${graph.tables.length}`}
              graph={graph}
              componentId={componentId}
              search={search}
              onSearchChange={setSearch}
              onSelectTable={setSelectedTable}
            />
          </div>
        )}
        {selectedTable ? (
          <p className="text-xs text-muted-foreground">
            Selected: <span className="font-mono">{selectedTable}</span>
          </p>
        ) : null}
      </PageBody>

      <Dialog open={schemaFileOpen} onOpenChange={setSchemaFileOpen}>
        <DialogContent className="w-[min(56rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>Schema file</DialogTitle>
            <DialogDescription>
              The active schema returned by `getSchemas`, equivalent to the tables
              registered from convex/schema.ts.
            </DialogDescription>
          </DialogHeader>
          <JsonBlock value={schema} maxHeight="60vh" />
          <DialogFooter>
            <Button variant="outline" onClick={() => setSchemaFileOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
