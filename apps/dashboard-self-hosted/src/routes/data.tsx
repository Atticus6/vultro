import { useEffect, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowUp,
  Columns3,
  Database,
  Filter,
  ListFilter,
  Maximize2,
  Pencil,
  Plus,
  Search,
  Settings2,
  Trash2,
  X,
} from "lucide-react";
import { useMutation } from "convex/react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import { Checkbox } from "@vultro/ui/components/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@vultro/ui/components/dialog";
import { Input } from "@vultro/ui/components/input";
import { Label } from "@vultro/ui/components/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vultro/ui/components/table";
import { Textarea } from "@vultro/ui/components/textarea";
import { EmptyState, PageBody, PageHeader } from "@/components/app-shell";
import { ComponentSelector } from "@/components/component-selector";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { JsonBlock, PageSkeleton, Pagination, TableSkeleton } from "@/components/ui-kit";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import {
  errorMessage,
  formatTimestamp,
  parseJsonDocuments,
  parseJsonObject,
  shortId,
  stringifyJson,
} from "@/lib/format";
import {
  fieldsOfValidator,
  parseActiveSchema,
  type DocumentValue,
  type PaginatedDocs,
} from "@/lib/system-types";

/**
 * Data 页。
 *
 * 对齐官方 dashboard 的 DataView：
 * - 左侧表列表 + 搜索，移动端退化成下拉框；
 * - 多条件筛选（eq / neq / 比较 / contains / anyOf / noneOf）；
 * - 升序 / 降序切换、字段显示 / 隐藏、表设置；
 * - 分页浏览、JSON 新增（支持数组批量）、编辑、批量删除、清空表。
 *
 * 所有写操作都走 `_system/frontend/*` 系统 mutation，仍然经过核心事务
 * 与 schema 校验，不绕过 Vultro 的写入路径。
 */
export const Route = createFileRoute("/data")({
  validateSearch: (search: Record<string, unknown>): { table?: string } => ({
    table: typeof search.table === "string" ? search.table : undefined,
  }),
  component: DataPage,
});

type SystemMutation = (args: Record<string, unknown>) => Promise<unknown>;

type FilterOp =
  "eq" | "neq" | "lt" | "lte" | "gt" | "gte" | "contains" | "anyOf" | "noneOf";

interface AppliedFilter {
  field: string;
  op: FilterOp;
  value: string;
}

const FILTER_OPS: Array<{ value: FilterOp; label: string }> = [
  { value: "eq", label: "=" },
  { value: "neq", label: "≠" },
  { value: "lt", label: "<" },
  { value: "lte", label: "≤" },
  { value: "gt", label: ">" },
  { value: "gte", label: "≥" },
  { value: "contains", label: "包含" },
  { value: "anyOf", label: "in (逗号分隔)" },
  { value: "noneOf", label: "not in (逗号分隔)" },
];

/** 服务端用 `JSON.parse(atob(filters))` 解码，因此这里按同样格式编码。 */
function encodeFilters(
  filters: AppliedFilter[],
  order: "asc" | "desc",
): string | undefined {
  if (filters.length === 0) return undefined;
  try {
    return btoa(
      JSON.stringify({
        order,
        clauses: filters.map((filter) => ({
          field: filter.field,
          op: filter.op,
          value: filterValue(filter),
        })),
      }),
    );
  } catch {
    // 非 ASCII 值无法安全地经 atob 往返，退化为不过滤并在 UI 提示。
    return undefined;
  }
}

function parseScalar(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function filterValue(filter: AppliedFilter): unknown {
  if (filter.op === "contains") return filter.value;
  if (filter.op === "anyOf" || filter.op === "noneOf") {
    return filter.value
      .split(",")
      .map((value) => parseScalar(value.trim()))
      .filter((value) => value !== "");
  }
  return parseScalar(filter.value);
}

function cellText(value: unknown): string {
  if (value === undefined) return "—";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseCellDraft(draft: string): unknown {
  const trimmed = draft.trim();
  if (trimmed === "") return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return draft;
  }
}

function DataPage() {
  const { permissions } = useDeployment();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  const [componentId, setComponentId] = useState("");

  const schemaResponse = useSystemQuery<{ active?: string }>(
    "_system/frontend/getSchemas:default",
    { componentId: componentId || undefined },
  );
  const schema = useMemo(
    () => parseActiveSchema(schemaResponse?.active),
    [schemaResponse?.active],
  );
  const tables = schema?.tables ?? [];

  const activeTable = useMemo(() => {
    if (search.table && tables.some((table) => table.tableName === search.table)) {
      return search.table;
    }
    return tables[0]?.tableName;
  }, [search.table, tables]);

  const schemaTable = tables.find((table) => table.tableName === activeTable);
  const schemaFields = useMemo(
    () =>
      fieldsOfValidator(schemaTable?.documentType).filter(
        (field) => field !== "_id" && field !== "_creationTime",
      ),
    [schemaTable?.documentType],
  );

  const [tableSearch, setTableSearch] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);
  const [order, setOrder] = useState<"asc" | "desc">("desc");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filters, setFilters] = useState<AppliedFilter[]>([]);
  const [filterDraft, setFilterDraft] = useState<AppliedFilter | null>(null);
  const [hiddenFields, setHiddenFields] = useState<Set<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 切换表时回到第一页，并清空筛选 / 选中 / 字段隐藏，避免把上一张表的
  // 文档 ID 或字段名带过去。
  useEffect(() => {
    setPage(0);
    setSelected(new Set());
    setFilters([]);
    setFilterDraft(null);
    setHiddenFields(new Set());
    setActionError(null);
  }, [activeTable, componentId]);

  // 筛选条件变化时页面索引必须归零，否则会落在不存在的偏移量上。
  const filterKey = useMemo(() => JSON.stringify(filters), [filters]);
  useEffect(() => {
    setPage(0);
  }, [filterKey, order]);

  // 翻页 / 改每页大小时清空勾选，避免“全选当前页”把上一页的 ID 也包含进来。
  useEffect(() => {
    setSelected(new Set());
  }, [page, pageSize]);

  const encodedFilters = encodeFilters(filters, order);
  const queryArgs = useMemo(() => {
    const args: Record<string, unknown> = {
      table: activeTable ?? "",
      paginationOpts: { numItems: pageSize, cursor: String(page * pageSize) },
      ...(componentId ? { componentId } : {}),
    };
    if (encodedFilters) args.filters = encodedFilters;
    return args;
  }, [activeTable, page, pageSize, encodedFilters, componentId]);

  const result = useSystemQuery<PaginatedDocs>(
    "_system/frontend/paginatedTableDocuments:default",
    queryArgs,
  );
  const totalForTable = useSystemQuery<number>("_system/frontend/tableSize:default", {
    tableName: activeTable ?? "",
    ...(componentId ? { componentId } : {}),
  });

  const addDocument = useMutation(
    "_system/frontend/addDocument:default" as never,
  ) as unknown as SystemMutation;
  const patchFields = useMutation(
    "_system/frontend/patchDocumentsFields:default" as never,
  ) as unknown as SystemMutation;
  const replaceDocument = useMutation(
    "_system/frontend/replaceDocument:default" as never,
  ) as unknown as SystemMutation;
  const deleteDocuments = useMutation(
    "_system/frontend/deleteDocuments:default" as never,
  ) as unknown as SystemMutation;
  const clearTablePage = useMutation(
    "_system/frontend/clearTablePage:default" as never,
  ) as unknown as SystemMutation;
  const createTable = useMutation(
    "_system/frontend/createTable:default" as never,
  ) as unknown as SystemMutation;

  const docs = result?.page ?? [];

  const allFields = useMemo(() => {
    const fields: string[] = [...schemaFields];
    const seen = new Set(fields);
    for (const doc of docs) {
      for (const key of Object.keys(doc)) {
        if (key === "_id" || key === "_creationTime") continue;
        if (!seen.has(key)) {
          seen.add(key);
          fields.push(key);
        }
      }
    }
    return fields;
  }, [schemaFields, docs]);

  const columns = allFields.filter((field) => !hiddenFields.has(field));
  const filterFields = ["_creationTime", ...allFields];

  const filteredTables = useMemo(() => {
    const query = tableSearch.trim().toLowerCase();
    if (!query) return tables;
    return tables.filter((table) => table.tableName.toLowerCase().includes(query));
  }, [tables, tableSearch]);

  const [editor, setEditor] = useState<
    { mode: "add" } | { mode: "edit"; doc: DocumentValue } | null
  >(null);
  const [draft, setDraft] = useState("");
  const [editorError, setEditorError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [newTableName, setNewTableName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [editingCell, setEditingCell] = useState<{
    id: string;
    field: string;
  } | null>(null);
  const [cellDraft, setCellDraft] = useState("");
  const [cellError, setCellError] = useState<string | null>(null);

  function beginCellEdit(doc: DocumentValue, field: string) {
    if (permissions.isReadOnly) return;
    const value = doc[field];
    if (value !== null && typeof value === "object") {
      // 对象 / 数组字段用完整 JSON 编辑器，避免单元格里塞一整段 JSON。
      openEdit(doc);
      return;
    }
    setEditingCell({ id: doc._id, field });
    setCellDraft(value === null || value === undefined ? "" : String(value));
    setCellError(null);
  }

  async function commitCellEdit(doc: DocumentValue) {
    if (!editingCell || !activeTable) return;
    const field = editingCell.field;
    const original = doc[field];
    let value: unknown = cellDraft;
    try {
      if (typeof original === "number") {
        value = Number(cellDraft);
        if (!Number.isFinite(value)) throw new Error("需要数字");
      } else if (typeof original === "boolean") {
        value = cellDraft === "true";
      } else if (original === null) {
        value = cellDraft === "" ? null : parseCellDraft(cellDraft);
      } else if (typeof original !== "string") {
        value = parseCellDraft(cellDraft);
      }
    } catch (error) {
      setCellError(errorMessage(error));
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      await patchFields({
        table: activeTable,
        ids: [doc._id],
        fields: { [field]: value },
        ...(componentId ? { componentId } : {}),
      });
      setEditingCell(null);
      setCellError(null);
    } catch (error) {
      setCellError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  function openAdd() {
    setEditor({ mode: "add" });
    setDraft("{\n  \n}");
    setEditorError(null);
  }

  function openEdit(doc: DocumentValue) {
    setEditor({ mode: "edit", doc });
    setDraft(stringifyJson(doc));
    setEditorError(null);
  }

  async function saveDocument() {
    if (!editor || !activeTable) return;
    setSaving(true);
    setEditorError(null);
    try {
      if (editor.mode === "add") {
        const documents = parseJsonDocuments(draft);
        await addDocument({
          table: activeTable,
          documents,
          ...(componentId ? { componentId } : {}),
        });
      } else {
        const parsed = parseJsonObject(draft);
        await replaceDocument({
          id: editor.doc._id,
          ...(componentId ? { componentId } : {}),
          document: {
            ...parsed,
            _id: editor.doc._id,
            _creationTime: editor.doc._creationTime,
          },
        });
      }
      setEditor(null);
    } catch (error) {
      setEditorError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  async function removeSelected() {
    setBusy(true);
    setActionError(null);
    try {
      await deleteDocuments({
        toDelete: [...selected].map((id) => ({ id })),
        ...(componentId ? { componentId } : {}),
      });
      setSelected(new Set());
      setDeleteOpen(false);
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function clearTable() {
    if (!activeTable) return;
    setBusy(true);
    setActionError(null);
    try {
      await clearTablePage({
        tableName: activeTable,
        ...(componentId ? { componentId } : {}),
      });
      setSelected(new Set());
      setClearOpen(false);
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function submitCreateTable() {
    const name = newTableName.trim();
    if (!name) return;
    setSaving(true);
    setCreateError(null);
    try {
      await createTable({ table: name });
      setCreateOpen(false);
      setNewTableName("");
      await navigate({ search: { table: name } });
    } catch (error) {
      setCreateError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  if (!schema) return <PageSkeleton />;

  return (
    <>
      <PageHeader
        icon={Database}
        title="Data"
        description={
          activeTable
            ? `${activeTable} · ${(totalForTable ?? 0).toLocaleString()} 条文档`
            : "浏览和编辑部署里的文档"
        }
        actions={
          activeTable ? (
            <>
              <Button size="sm" onClick={openAdd} disabled={permissions.isReadOnly}>
                <Plus />
                Add
              </Button>
              <Button variant="outline" size="sm" onClick={() => setSettingsOpen(true)}>
                <Settings2 />
                Table settings
              </Button>
            </>
          ) : null
        }
      />
      <PageBody>
        <div className="grid gap-4 lg:grid-cols-[15rem_minmax(0,1fr)]">
          <aside className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3">
            <ComponentSelector
              value={componentId}
              onChange={(next) => {
                setComponentId(next);
                void navigate({ search: {} });
              }}
            />
            <div className="flex flex-col gap-1">
              <h3 className="text-xs font-semibold text-muted-foreground">Tables</h3>
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 pl-7"
                  placeholder="Search tables..."
                  value={tableSearch}
                  onChange={(event) => setTableSearch(event.target.value)}
                />
              </div>
            </div>
            <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto lg:max-h-none">
              {filteredTables.map((table) => (
                <button
                  key={table.tableName}
                  type="button"
                  onClick={() => void navigate({ search: { table: table.tableName } })}
                  className={`flex items-center justify-between gap-2 rounded px-2 py-1.5 text-left font-mono text-xs hover:bg-muted ${
                    table.tableName === activeTable
                      ? "bg-muted font-medium text-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  <span className="truncate">{table.tableName}</span>
                  <span className="text-[10px]">{table.indexes.length} idx</span>
                </button>
              ))}
              {filteredTables.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">没有匹配的表</p>
              ) : null}
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCreateOpen(true)}
              disabled={permissions.isReadOnly || Boolean(componentId)}
              title={
                componentId
                  ? "组件的表由 convex.config.ts 定义，不能在 dashboard 里创建"
                  : undefined
              }
            >
              <Plus />
              Create Table
            </Button>
          </aside>

          <div className="flex min-w-0 flex-col gap-3">
            {/* 移动端用下拉框代替左侧表列表。 */}
            <select
              aria-label="表"
              className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm lg:hidden"
              value={activeTable ?? ""}
              onChange={(event) => {
                void navigate({ search: { table: event.target.value } });
              }}
            >
              {tables.map((table) => (
                <option key={table.tableName} value={table.tableName}>
                  {table.tableName}
                </option>
              ))}
            </select>

            {!activeTable ? (
              <EmptyState
                icon={Database}
                title="这个部署还没有表"
                description="先在 convex/schema.ts 里定义表，或点击左侧 Create Table 创建一个空表。"
              />
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setFilterDraft({ field: allFields[0] ?? "", op: "eq", value: "" })
                    }
                    disabled={allFields.length === 0}
                  >
                    <Filter />
                    Add a filter
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setOrder((value) => (value === "desc" ? "asc" : "desc"));
                    }}
                  >
                    {order === "desc" ? <ArrowDown /> : <ArrowUp />}
                    {order === "desc" ? "Newest first" : "Oldest first"}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setFieldsOpen(true)}>
                    <Columns3 />
                    Fields ({columns.length}/{allFields.length})
                  </Button>
                  <select
                    aria-label="每页"
                    className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm"
                    value={pageSize}
                    onChange={(event) => {
                      setPageSize(Number(event.target.value));
                      setPage(0);
                    }}
                  >
                    {[25, 50, 100, 200].map((size) => (
                      <option key={size} value={size}>
                        每页 {size}
                      </option>
                    ))}
                  </select>

                  <Button
                    variant="outline"
                    size="sm"
                    className="gap-1.5 font-mono text-xs"
                    onClick={() => setSettingsOpen(true)}
                  >
                    <ListFilter />
                    Index by_creation_time
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    {(totalForTable ?? 0).toLocaleString()} documents
                  </span>
                  <div className="ml-auto flex items-center gap-2">
                    {selected.size > 0 ? (
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={permissions.isReadOnly}
                        onClick={() => setDeleteOpen(true)}
                      >
                        <Trash2 />
                        删除 {selected.size} 条
                      </Button>
                    ) : null}
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={permissions.isReadOnly}
                      onClick={() => setClearOpen(true)}
                    >
                      <Trash2 />
                      Clear table
                    </Button>
                  </div>
                </div>

                {filterDraft ? (
                  <div className="flex flex-wrap items-end gap-2 rounded-lg border border-dashed border-border p-3">
                    <div className="flex flex-col gap-1">
                      <Label className="text-xs text-muted-foreground">Field</Label>
                      <select
                        className="h-8 min-w-32 rounded-lg border border-input bg-transparent px-2 text-sm"
                        value={filterDraft.field}
                        onChange={(event) =>
                          setFilterDraft({ ...filterDraft, field: event.target.value })
                        }
                      >
                        {filterFields.map((field) => (
                          <option key={field} value={field}>
                            {field}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label className="text-xs text-muted-foreground">Operator</Label>
                      <select
                        className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm"
                        value={filterDraft.op}
                        onChange={(event) =>
                          setFilterDraft({
                            ...filterDraft,
                            op: event.target.value as FilterOp,
                          })
                        }
                      >
                        {FILTER_OPS.map((op) => (
                          <option key={op.value} value={op.value}>
                            {op.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label className="text-xs text-muted-foreground">Value</Label>
                      <Input
                        className="h-8 w-48"
                        placeholder="value"
                        value={filterDraft.value}
                        onChange={(event) =>
                          setFilterDraft({ ...filterDraft, value: event.target.value })
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            addFilter();
                          }
                        }}
                      />
                    </div>
                    <Button size="sm" onClick={addFilter}>
                      <Plus />
                      Add
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setFilterDraft(null)}
                    >
                      <X />
                      取消
                    </Button>
                  </div>
                ) : null}

                {filters.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1">
                    {filters.map((filter, index) => (
                      <Badge
                        key={`${filter.field}-${index}`}
                        variant="outline"
                        className="gap-1"
                      >
                        <span className="font-mono">{filter.field}</span>
                        <span>
                          {FILTER_OPS.find((op) => op.value === filter.op)?.label ??
                            filter.op}
                        </span>
                        <span className="font-mono">{filter.value}</span>
                        <button
                          type="button"
                          aria-label="移除筛选"
                          onClick={() =>
                            setFilters((current) =>
                              current.filter((_, itemIndex) => itemIndex !== index),
                            )
                          }
                        >
                          <X className="size-3" />
                        </button>
                      </Badge>
                    ))}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setFilters([]);
                        setFilterDraft(null);
                      }}
                    >
                      清除筛选
                    </Button>
                  </div>
                ) : null}

                {permissions.isReadOnly ? (
                  <p className="text-xs text-amber-600 dark:text-amber-300">
                    当前 admin key 是只读的，写入操作已禁用。
                  </p>
                ) : null}
                {actionError ? (
                  <p className="text-sm text-destructive">操作失败：{actionError}</p>
                ) : null}
                {filters.length > 0 && !encodedFilters ? (
                  <p className="text-xs text-amber-600 dark:text-amber-300">
                    筛选值包含非 ASCII 字符，当前无法编码到服务端；请改用 ASCII 值。
                  </p>
                ) : null}

                {result === undefined ? (
                  <TableSkeleton rows={6} />
                ) : (
                  <div className="overflow-hidden rounded-xl border border-border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-8">
                            <Checkbox
                              aria-label="全选当前页"
                              checked={docs.length > 0 && selected.size === docs.length}
                              onCheckedChange={(checked: boolean) => {
                                setSelected(
                                  checked
                                    ? new Set(docs.map((doc) => doc._id))
                                    : new Set(),
                                );
                              }}
                            />
                          </TableHead>
                          <TableHead>_id</TableHead>
                          <TableHead>
                            <button
                              type="button"
                              className="inline-flex items-center gap-1 hover:text-foreground"
                              onClick={() =>
                                setOrder((value) => (value === "desc" ? "asc" : "desc"))
                              }
                            >
                              _creationTime
                              {order === "desc" ? (
                                <ArrowDown className="size-3" />
                              ) : (
                                <ArrowUp className="size-3" />
                              )}
                            </button>
                          </TableHead>
                          {columns.map((column) => (
                            <TableHead key={column}>{column}</TableHead>
                          ))}
                          <TableHead className="w-8" />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {docs.length === 0 ? (
                          <TableRow>
                            <TableCell
                              colSpan={4 + columns.length}
                              className="py-10 text-center text-sm text-muted-foreground"
                            >
                              没有符合条件的文档
                            </TableCell>
                          </TableRow>
                        ) : (
                          docs.map((doc) => (
                            <TableRow
                              key={doc._id}
                              className="cursor-pointer"
                              onClick={() => openEdit(doc)}
                            >
                              <TableCell
                                onClick={(event) => event.stopPropagation()}
                                className="w-8"
                              >
                                <Checkbox
                                  aria-label={`选择 ${doc._id}`}
                                  checked={selected.has(doc._id)}
                                  onCheckedChange={(checked: boolean) => {
                                    setSelected((current) => {
                                      const next = new Set(current);
                                      if (checked) next.add(doc._id);
                                      else next.delete(doc._id);
                                      return next;
                                    });
                                  }}
                                />
                              </TableCell>
                              <TableCell className="font-mono text-xs" title={doc._id}>
                                <button
                                  type="button"
                                  className="underline-offset-4 hover:underline"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    openEdit(doc);
                                  }}
                                >
                                  {shortId(doc._id)}
                                </button>
                              </TableCell>
                              <TableCell className="text-xs text-muted-foreground">
                                {formatTimestamp(doc._creationTime)}
                              </TableCell>
                              {columns.map((column) => (
                                <TableCell
                                  key={column}
                                  className="max-w-64 truncate text-xs"
                                >
                                  {cellText(doc[column])}
                                </TableCell>
                              ))}
                              <TableCell>
                                <Button
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label="编辑文档"
                                  title="编辑文档"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    openEdit(doc);
                                  }}
                                >
                                  <Pencil />
                                </Button>
                              </TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </Table>
                  </div>
                )}

                <Pagination
                  page={page}
                  hasPrevious={page > 0}
                  hasNext={!result?.isDone && docs.length > 0}
                  onPrevious={() => setPage((value) => Math.max(0, value - 1))}
                  onNext={() => setPage((value) => value + 1)}
                  total={totalForTable}
                />
              </>
            )}
          </div>
        </div>
      </PageBody>

      <Dialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editor?.mode === "add" ? `Add documents · ${activeTable}` : "编辑文档"}
            </DialogTitle>
            <DialogDescription>
              新增时可以传单个 JSON 对象或对象数组；`_id` 和 `_creationTime`
              由数据库管理。
            </DialogDescription>
          </DialogHeader>
          <Textarea
            className="thin-scrollbar min-h-64 max-h-[50vh] overflow-auto font-mono text-xs"
            value={draft}
            spellCheck={false}
            onChange={(event) => setDraft(event.target.value)}
          />
          {permissions.isReadOnly ? (
            <p className="text-xs text-amber-600 dark:text-amber-300">
              当前 admin key 是只读的，不能保存修改。
            </p>
          ) : null}
          {editorError ? <p className="text-sm text-destructive">{editorError}</p> : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditor(null)}>
              取消
            </Button>
            <Button
              onClick={() => void saveDocument()}
              disabled={saving || permissions.isReadOnly}
            >
              {saving ? "保存中…" : editor?.mode === "add" ? "创建" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={fieldsOpen} onOpenChange={setFieldsOpen}>
        <DialogContent className="w-[min(28rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>Show or hide fields</DialogTitle>
            <DialogDescription>只影响当前表格的显示，不修改文档数据。</DialogDescription>
          </DialogHeader>
          <div className="flex max-h-80 flex-col gap-2 overflow-y-auto">
            {allFields.map((field) => (
              <label key={field} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={!hiddenFields.has(field)}
                  onCheckedChange={(checked: boolean) => {
                    setHiddenFields((current) => {
                      const next = new Set(current);
                      if (checked) next.delete(field);
                      else next.add(field);
                      return next;
                    });
                  }}
                />
                <span className="font-mono text-xs">{field}</span>
              </label>
            ))}
            {allFields.length === 0 ? (
              <p className="text-sm text-muted-foreground">这张表没有可显示的字段。</p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setHiddenFields(new Set())}>
              全部显示
            </Button>
            <Button onClick={() => setFieldsOpen(false)}>完成</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent className="w-[min(36rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>{activeTable} settings</DialogTitle>
            <DialogDescription>
              {(totalForTable ?? 0).toLocaleString()} 条文档 ·{" "}
              {schemaTable?.indexes.length ?? 0} 个索引
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="grid gap-2 sm:grid-cols-3">
              <div className="rounded-lg border border-border p-2 text-xs">
                <div className="text-muted-foreground">Documents</div>
                <div className="font-mono">{(totalForTable ?? 0).toLocaleString()}</div>
              </div>
              <div className="rounded-lg border border-border p-2 text-xs">
                <div className="text-muted-foreground">Fields</div>
                <div className="font-mono">{allFields.length}</div>
              </div>
              <div className="rounded-lg border border-border p-2 text-xs">
                <div className="text-muted-foreground">Indexes</div>
                <div className="font-mono">{schemaTable?.indexes.length ?? 0}</div>
              </div>
            </div>
            <div className="flex flex-wrap gap-1">
              {(schemaTable?.indexes ?? []).map((index) => (
                <Badge key={index.indexDescriptor} variant="outline">
                  {index.indexDescriptor}: {index.fields.join(", ")}
                </Badge>
              ))}
              {(schemaTable?.indexes.length ?? 0) === 0 ? (
                <span className="text-xs text-muted-foreground">没有索引</span>
              ) : null}
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-xs text-muted-foreground">Validator</Label>
              <JsonBlock value={schemaTable?.documentType ?? {}} maxHeight="16rem" />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="destructive"
              disabled={permissions.isReadOnly}
              onClick={() => {
                setSettingsOpen(false);
                setClearOpen(true);
              }}
            >
              <Trash2 />
              Clear table
            </Button>
            <Button variant="outline" disabled title="Vultro 暂未暴露动态删表接口">
              Delete Table
            </Button>
            <Button variant="outline" onClick={() => setSettingsOpen(false)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CreateTableDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        value={newTableName}
        onValueChange={setNewTableName}
        error={createError}
        pending={saving}
        onSubmit={submitCreateTable}
      />

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`删除 ${selected.size} 条文档？`}
        description="删除后无法恢复；如果部署开启了历史记录，可以从 deployment 快照恢复。"
        confirmLabel="删除"
        destructive
        pending={busy}
        onConfirm={removeSelected}
      />
      <ConfirmDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        title={`清空 ${activeTable}？`}
        description={`将删除 ${activeTable} 的文档；单次调用最多清理 4000 条，数据量很大时可以重复执行。`}
        confirmLabel="清空"
        destructive
        pending={busy}
        onConfirm={clearTable}
      />
    </>
  );

  function addFilter() {
    if (!filterDraft) return;
    if (!filterDraft.field || !filterDraft.value.trim()) {
      setActionError("筛选条件需要字段和值。");
      return;
    }
    setActionError(null);
    setFilters((current) => [...current, filterDraft]);
    setFilterDraft(null);
  }
}

function CreateTableDialog({
  open,
  onOpenChange,
  value,
  onValueChange,
  error,
  pending,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: string;
  onValueChange: (value: string) => void;
  error: string | null;
  pending: boolean;
  onSubmit: () => Promise<void>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(28rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>创建表</DialogTitle>
          <DialogDescription>
            表名不需要在 schema.ts 里预先声明；创建后即可写入文档。
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Label htmlFor="new-table-name">表名</Label>
          <Input
            id="new-table-name"
            value={value}
            placeholder="my_table"
            onChange={(event) => onValueChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void onSubmit();
            }}
          />
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button onClick={() => void onSubmit()} disabled={!value.trim() || pending}>
            {pending ? "创建中…" : "创建"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
