import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Code2,
  ChevronDown,
  ChevronRight,
  Columns3,
  Copy,
  Database,
  ExternalLink,
  Eye,
  Filter,
  Fingerprint,
  Info,
  Maximize2,
  MoreVertical,
  Pencil,
  Plus,
  Search,
  Settings2,
  Table2,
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
import { EmptyState, PageHeader } from "@/components/app-shell";
import { CodeEditor } from "@/components/code-editor";
import { ComponentSelector } from "@/components/component-selector";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { PageSkeleton, TableSkeleton } from "@/components/ui-kit";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import {
  errorMessage,
  formatTimestamp,
  parseJsonDocuments,
  parseJsonObject,
  stringifyJson,
} from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { translate, type Locale, type TranslationKey } from "@/lib/i18n/messages";
import {
  fieldsOfValidator,
  parseActiveSchema,
  type DocumentValue,
  type PaginatedDocs,
  type SchemaTable,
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
  validateSearch: (
    search: Record<string, unknown>,
  ): { table?: string; component?: string } => ({
    table: typeof search.table === "string" ? search.table : undefined,
    component: typeof search.component === "string" ? search.component : undefined,
  }),
  component: DataPage,
});

type SystemMutation = (args: Record<string, unknown>) => Promise<unknown>;

type FilterOp =
  "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "between" | "type" | "notType";

/** 字段类型决定可用操作符与值编辑器（官方按运行时类型区分）。 */
type FieldKind = "string" | "number" | "boolean" | "id" | "datetime";

interface AppliedFilter {
  field: string;
  /** 创建过滤器时固定下来，避免 schema 变化导致编辑器中途换类型。 */
  kind: FieldKind;
  op: FilterOp;
  /** 编辑器里的原始文本；字符串字段保存带引号的 JSON 文本。 */
  value: string;
  /** “is between” 的上界。 */
  value2?: string;
  /** “is type” / “is not type” 选中的类型名。 */
  typeName?: string;
}

/** 官方操作符文案与 chip 中的符号；不同字段类型取其中一部分。 */
const FILTER_OPS: Record<FilterOp, { labelKey: TranslationKey; chip: string }> = {
  eq: { labelKey: "data.op.eq", chip: "=" },
  neq: { labelKey: "data.op.neq", chip: "≠" },
  gt: { labelKey: "data.op.gt", chip: ">" },
  gte: { labelKey: "data.op.gte", chip: "≥" },
  lt: { labelKey: "data.op.lt", chip: "<" },
  lte: { labelKey: "data.op.lte", chip: "≤" },
  between: { labelKey: "data.op.between", chip: "between" },
  type: { labelKey: "data.op.type", chip: "is" },
  notType: { labelKey: "data.op.notType", chip: "is not" },
};

/** 字符串 / 布尔 / Id 字段支持相等、大小比较与类型判断。 */
const STRING_FILTER_OPS: FilterOp[] = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "type",
  "notType",
];

/** 数值与时间字段支持相等、范围比较和 “is between”。 */
const NUMBER_FILTER_OPS: FilterOp[] = ["eq", "gt", "gte", "lt", "lte", "between"];

/** 官方 “is type” 下拉框中的完整类型集合。 */
const FILTER_TYPES = [
  "string",
  "boolean",
  "number",
  "bigint",
  "null",
  "object",
  "array",
  "id",
  "bytes",
  "unset",
] as const;

function filterOpsForKind(kind: FieldKind): FilterOp[] {
  return kind === "number" || kind === "datetime" ? NUMBER_FILTER_OPS : STRING_FILTER_OPS;
}

/** “is type” 打开时默认选中的类型，贴近官方对当前字段的推断。 */
function defaultTypeName(kind: FieldKind): string {
  if (kind === "number" || kind === "datetime") return "number";
  if (kind === "boolean") return "boolean";
  if (kind === "id") return "id";
  return "string";
}

/** 把 `Date` 转成 `<input type="datetime-local">` 需要的本地时间字符串。 */
function toDatetimeLocal(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 官方 chip 使用 `2026/12/03 06:21:50` 这种本地时间格式。 */
function formatDatetimeLabel(raw: string): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 服务端用 `JSON.parse(atob(filters))` 解码，因此这里按同样格式编码。 */
function encodeFilters(
  filters: AppliedFilter[],
  order: "asc" | "desc",
): string | undefined {
  if (filters.length === 0) return undefined;
  // 官方先把 JSON 转成 UTF-8 字节再 base64；这样中文 / emoji 过滤值
  // 不会像直接 btoa 那样抛 `InvalidCharacterError`。
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      order,
      clauses: filters.map((filter) => ({
        field: filter.field,
        op: filter.op,
        value: filterValue(filter),
      })),
    }),
  );
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** 按字段类型把编辑器文本转成服务端可比较的值。 */
function parseFilterValue(raw: string, kind: FieldKind): unknown {
  if (kind === "number") return Number(raw || 0);
  if (kind === "boolean") return raw === "true";
  if (kind === "datetime") return new Date(raw).getTime();
  // 字符串 / Id 使用 JSON 字面量；用户直接输入裸文本时也接受，避免
  // 因为少写引号导致过滤器完全失效。
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "string") return parsed;
  } catch {
    // 不是 JSON，按原始字符串处理。
  }
  return raw;
}

function filterValue(filter: AppliedFilter): unknown {
  if (filter.op === "type" || filter.op === "notType") {
    return filter.typeName ?? "string";
  }
  if (filter.op === "between") {
    return [
      parseFilterValue(filter.value, filter.kind),
      parseFilterValue(filter.value2 ?? "", filter.kind),
    ];
  }
  return parseFilterValue(filter.value, filter.kind);
}

/** chip 中的值展示：字符串保留引号，时间使用官方本地格式。 */
function filterChipValue(filter: AppliedFilter, locale: Locale): string {
  if (filter.op === "type" || filter.op === "notType") {
    return filter.typeName ?? "string";
  }
  const format = (raw: string) => {
    if (filter.kind === "datetime") return formatDatetimeLabel(raw);
    if (filter.kind === "string" || filter.kind === "id") {
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed === "string") return JSON.stringify(parsed);
      } catch {
        // 保持用户输入的原始文本。
      }
    }
    return raw;
  };
  if (filter.op === "between") {
    return `${format(filter.value)} ${translate(locale, "data.and")} ${format(
      filter.value2 ?? "",
    )}`;
  }
  return format(filter.value);
}

/** 与官方表格一致：字符串带引号、缺失字段显示 unset、其余按 JSON 展示。 */
function cellText(value: unknown): string {
  if (value === undefined) return "unset";
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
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

function templateForTable(table: SchemaTable | undefined): string {
  const documentType = table?.documentType as
    | {
        type?: string;
        value?: Record<string, { fieldType?: { type?: string } }>;
      }
    | undefined;
  const fields = documentType?.value ?? {};
  const template: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(fields)) {
    switch (field.fieldType?.type) {
      case "string":
        template[name] = "";
        break;
      case "number":
      case "bigint":
        template[name] = 0;
        break;
      case "boolean":
        template[name] = false;
        break;
      case "array":
        template[name] = [];
        break;
      case "object":
        template[name] = {};
        break;
      case "id":
        template[name] = "";
        break;
      default:
        template[name] = null;
    }
  }
  return JSON.stringify(template, null, 2);
}

function validatorToTs(validator: unknown): string {
  if (!validator || typeof validator !== "object") return "v.any()";
  const value = validator as {
    type?: string;
    value?: unknown;
    tableName?: string;
  };
  switch (value.type) {
    case "string":
      return "v.string()";
    case "number":
      return "v.float64()";
    case "bigint":
      return "v.int64()";
    case "boolean":
      return "v.boolean()";
    case "bytes":
      return "v.bytes()";
    case "null":
      return "v.null()";
    case "any":
      return "v.any()";
    case "id":
      return `v.id("${value.tableName ?? ""}")`;
    case "literal":
      return `v.literal(${JSON.stringify(value.value)})`;
    case "array":
      return `v.array(${validatorToTs(value.value)})`;
    case "record":
      return "v.any()";
    case "union": {
      const members = Array.isArray(value.value) ? value.value : [];
      return `v.union(${members.map(validatorToTs).join(", ")})`;
    }
    case "object": {
      const fields = value.value;
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
        return "v.object({})";
      }
      const lines = Object.entries(fields as Record<string, unknown>).map(
        ([name, field]) => {
          const entry = field as { fieldType?: unknown; optional?: boolean };
          const type = validatorToTs(entry.fieldType);
          return `    ${name}: ${entry.optional ? `v.optional(${type})` : type},`;
        },
      );
      return `v.object({\n${lines.join("\n")}\n  })`;
    }
    default:
      return "v.any()";
  }
}

function tableSchemaCode(tableName: string, documentType: unknown): string {
  const type = documentType as { type?: string; value?: Record<string, unknown> };
  const fields = type?.type === "object" && type.value ? Object.entries(type.value) : [];
  const lines = fields.map(([name, field]) => {
    const entry = field as { fieldType?: unknown; optional?: boolean };
    const ts = validatorToTs(entry.fieldType);
    return `    ${name}: ${entry.optional ? `v.optional(${ts})` : ts},`;
  });
  return `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  ${tableName}: defineTable({
${lines.join("\n")}
  }),
});
`;
}

function DataPage() {
  const { permissions } = useDeployment();
  const { t, locale } = useI18n();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  const [componentId, setComponentId] = useState(search.component ?? "");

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
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [filterSearch, setFilterSearch] = useState("");
  const [editingFilter, setEditingFilter] = useState<number | null>(null);
  const [hiddenFields, setHiddenFields] = useState<Set<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setComponentId(search.component ?? "");
  }, [search.component]);

  // 切换表时回到第一页，并清空筛选 / 选中 / 字段隐藏，避免把上一张表的
  // 文档 ID 或字段名带过去。
  useEffect(() => {
    setPage(0);
    setSelected(new Set());
    setFilters([]);
    setFilterMenuOpen(false);
    setFilterSearch("");
    setEditingFilter(null);
    setHiddenFields(new Set());
    setActionError(null);
    setAddPanelOpen(false);
    setSortField("_creationTime");
    setSortOverride(false);
    setIndexName("by_creation_time");
    setIndexMenuOpen(false);
    setIndexSearch("");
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

  const [sortField, setSortField] = useState("_creationTime");
  const [sortOverride, setSortOverride] = useState(false);
  const [indexName, setIndexName] = useState("by_creation_time");
  const [indexMenuOpen, setIndexMenuOpen] = useState(false);
  const [indexSearch, setIndexSearch] = useState("");
  const indexMenuRef = useRef<HTMLDivElement>(null);

  const encodedFilters = encodeFilters(filters, order);
  const queryArgs = useMemo(() => {
    const args: Record<string, unknown> = {
      table: activeTable ?? "",
      paginationOpts: { numItems: pageSize, cursor: String(page * pageSize) },
      // 索引决定服务端全表排序顺序；客户端只负责展示当前页。
      index: indexName,
      ...(sortOverride ? { sortField } : {}),
      ...(componentId ? { componentId } : {}),
    };
    if (encodedFilters) args.filters = encodedFilters;
    return args;
  }, [
    activeTable,
    page,
    pageSize,
    encodedFilters,
    componentId,
    indexName,
    sortField,
    sortOverride,
  ]);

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
  const runCustomQueryMutation = useMutation(
    "_system/frontend/runCustomQuery:default" as never,
  ) as unknown as (args: {
    path: string;
    args?: Record<string, unknown>;
    componentId?: string;
  }) => Promise<{ value: unknown; logLines: string[] }>;

  const [columnMenu, setColumnMenu] = useState<{
    field: string;
    x: number;
    y: number;
  } | null>(null);
  // 服务端已经按索引 / 列排序返回当前页，客户端不再二次排序，
  // 否则同值文档的 `_creationTime` 兜底顺序会被打乱。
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
  // 官方字段菜单顺序固定为：_id、schema 字段、_creationTime。
  const filterFields = ["_id", ...allFields, "_creationTime"];
  const indexOptions = useMemo(
    () => [
      { name: "by_creation_time", fields: ["_creationTime"] },
      { name: "by_id", fields: ["_id"] },
      ...(schemaTable?.indexes ?? []).map((index) => ({
        name: index.indexDescriptor,
        fields: index.fields,
      })),
    ],
    [schemaTable],
  );
  const visibleIndexOptions = indexOptions.filter((option) =>
    option.name.toLowerCase().includes(indexSearch.trim().toLowerCase()),
  );

  /**
   * 字段类型表。官方按类型决定操作符和值编辑器：
   * - `_id` → Id（字符串编辑器）；
   * - `_creationTime` → 时间（datetime 编辑器 + is between）；
   * - schema 里的 number / boolean / id 按声明类型；
   * - schema 未覆盖的动态字段用当前页第一个非空值推断。
   */
  const filterKinds = useMemo(() => {
    const map = new Map<string, FieldKind>();
    const documentType = schemaTable?.documentType as
      { type?: string; value?: Record<string, unknown> } | undefined;
    for (const field of filterFields) {
      if (field === "_id") {
        map.set(field, "id");
        continue;
      }
      if (field === "_creationTime") {
        map.set(field, "datetime");
        continue;
      }
      const declared = (
        documentType?.value?.[field] as { fieldType?: { type?: string } } | undefined
      )?.fieldType?.type;
      if (declared === "number" || declared === "boolean" || declared === "id") {
        map.set(field, declared);
        continue;
      }
      const sample = docs.find((doc) => doc[field] !== undefined)?.[field];
      map.set(
        field,
        typeof sample === "number"
          ? "number"
          : typeof sample === "boolean"
            ? "boolean"
            : "string",
      );
    }
    return map;
  }, [filterFields, docs, schemaTable?.documentType]);

  /** 字段元数据（Vultro `.meta()` 扩展），用于表头 tooltip / 列菜单。 */
  const fieldMetas = useMemo(() => {
    const map = new Map<string, { title: string; description?: string }>();
    const documentType = schemaTable?.documentType as
      | {
          value?: Record<string, { title?: unknown; description?: unknown }>;
        }
      | undefined;
    for (const [name, entry] of Object.entries(documentType?.value ?? {})) {
      if (typeof entry?.title === "string") {
        map.set(name, {
          title: entry.title,
          ...(typeof entry.description === "string"
            ? { description: entry.description }
            : {}),
        });
      }
    }
    return map;
  }, [schemaTable?.documentType]);

  /**
   * 官方 Add filter 的箭头表示「该字段有多个过滤入口」，会展开子菜单
   * （Table scan / 普通索引 / 搜索索引）。当前 dashboard 的过滤器始终走
   * scan，因此只对齐官方在 scan 模式下的箭头规则：
   * - `_id` / `_creationTime` 有系统索引；
   * - 普通索引的第一个字段可以直接建索引过滤；
   * - 搜索索引的 searchField 可以切换成搜索过滤；
   * - 搜索索引的 filterFields 只有在当前索引就是该搜索索引时才有入口，
   *   默认 scan 模式下不显示箭头（例如 messages.author）；
   * - 向量索引不参与官方字段过滤菜单，不显示箭头。
   */
  const indexedFilterFields = useMemo(() => {
    const fields = new Set<string>(["_id", "_creationTime"]);
    for (const index of schemaTable?.indexes ?? []) {
      const first = index.fields[0];
      if (first) fields.add(first);
    }
    for (const entry of schemaTable?.searchIndexes ?? []) {
      const index = entry as { searchField?: string };
      if (index.searchField) fields.add(index.searchField);
    }
    return fields;
  }, [schemaTable]);

  function openSettings(view: "schema" | "indexes" | "metrics") {
    setAddPanelOpen(false);
    setSettingsView(view);
    setSchemaTab("saved");
  }

  const filteredTables = useMemo(() => {
    const query = tableSearch.trim().toLowerCase();
    if (!query) return tables;
    return tables.filter((table) => table.tableName.toLowerCase().includes(query));
  }, [tables, tableSearch]);

  const [editor, setEditor] = useState<{ doc: DocumentValue } | null>(null);
  const [addPanelOpen, setAddPanelOpen] = useState(false);
  const [addDraft, setAddDraft] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [editorError, setEditorError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [newTableName, setNewTableName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const [settingsView, setSettingsView] = useState<
    "schema" | "indexes" | "metrics" | null
  >(null);
  const [schemaTab, setSchemaTab] = useState<"saved" | "generated">("saved");
  const [customQueryOpen, setCustomQueryOpen] = useState(false);
  const [customQueryPath, setCustomQueryPath] = useState("messages:list");
  const [customQueryArgs, setCustomQueryArgs] = useState("{}");
  const [customQueryOutput, setCustomQueryOutput] = useState<string | null>(null);
  const panelOpen = addPanelOpen || settingsView !== null;
  useEffect(() => {
    if (!settingsMenuOpen) return;
    const close = () => setSettingsMenuOpen(false);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [settingsMenuOpen]);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [editingCell, setEditingCell] = useState<{
    id: string;
    field: string;
  } | null>(null);
  const [cellDraft, setCellDraft] = useState("");
  const [cellError, setCellError] = useState<string | null>(null);
  const [cellMenu, setCellMenu] = useState<{
    doc: DocumentValue;
    field: string;
    x: number;
    y: number;
  } | null>(null);
  useEffect(() => {
    if (!indexMenuOpen) return;
    const close = (event: PointerEvent) => {
      if (indexMenuRef.current && !indexMenuRef.current.contains(event.target as Node)) {
        setIndexMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [indexMenuOpen]);

  useEffect(() => {
    if (!cellMenu) return;
    const close = () => setCellMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setCellMenu(null);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [cellMenu]);

  useEffect(() => {
    if (!columnMenu) return;
    const close = () => setColumnMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setColumnMenu(null);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [columnMenu]);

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
        if (!Number.isFinite(value)) {
          throw new Error(translate(locale, "parseJson.expectedNumber"));
        }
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

  async function runCustomQuery() {
    setCustomQueryOutput(null);
    try {
      const parsed = customQueryArgs.trim() === "" ? {} : JSON.parse(customQueryArgs);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Arguments must be a JSON object.");
      }
      const result = await runCustomQueryMutation({
        path: customQueryPath.trim(),
        args: parsed as Record<string, unknown>,
        ...(componentId ? { componentId } : {}),
      });
      setCustomQueryOutput(JSON.stringify(result.value ?? null, null, 2));
    } catch (cause) {
      setCustomQueryOutput(errorMessage(cause));
    }
  }

  function openAddPanel() {
    setAddDraft(templateForTable(schemaTable));
    setAddError(null);
    setSettingsView(null);
    setAddPanelOpen(true);
  }

  async function submitAdd() {
    if (!activeTable) return;
    setSaving(true);
    setAddError(null);
    try {
      const documents = parseJsonDocuments(addDraft, locale);
      await addDocument({
        table: activeTable,
        documents,
        ...(componentId ? { componentId } : {}),
      });
      setAddPanelOpen(false);
    } catch (error) {
      setAddError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  function openEdit(doc: DocumentValue) {
    setEditor({ doc });
    setDraft(stringifyJson(doc));
    setEditorError(null);
  }

  async function saveDocument() {
    if (!editor || !activeTable) return;
    setSaving(true);
    setEditorError(null);
    try {
      const parsed = parseJsonObject(draft, locale);
      await replaceDocument({
        id: editor.doc._id,
        ...(componentId ? { componentId } : {}),
        document: {
          ...parsed,
          _id: editor.doc._id,
          _creationTime: editor.doc._creationTime,
        },
      });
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
      <div
        className={
          panelOpen
            ? "grid min-h-dvh gap-0 bg-background lg:grid-cols-[23.625rem_minmax(0,1fr)_32rem] 2xl:grid-cols-[23.625rem_minmax(0,1fr)_42rem]"
            : "grid min-h-dvh gap-0 bg-background lg:grid-cols-[23.625rem_minmax(0,1fr)]"
        }
      >
        <aside className="flex flex-col gap-2 border-r border-border bg-muted/30 px-3 py-4">
          <ComponentSelector
            value={componentId}
            onChange={(next) => {
              setComponentId(next);
              void navigate({
                search: next ? { component: next } : {},
              });
            }}
          />
          <div className="flex flex-col gap-1">
            <h3 className="text-xs font-semibold text-muted-foreground">
              {t("data.tables")}
            </h3>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-8 pl-7"
                placeholder={t("data.searchTables")}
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
                onClick={() =>
                  void navigate({
                    search: {
                      table: table.tableName,
                      ...(componentId ? { component: componentId } : {}),
                    },
                  })
                }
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
              <p className="px-2 py-2 text-xs text-muted-foreground">
                {t("data.noMatchingTables")}
              </p>
            ) : null}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setCreateOpen(true)}
            disabled={permissions.isReadOnly || Boolean(componentId)}
            title={componentId ? t("data.createTableComponentHint") : undefined}
          >
            <Plus />
            {t("data.createTable")}
          </Button>
        </aside>

        <div className="flex min-w-0 flex-col gap-3 pt-2 pb-6 pr-6 pl-8">
          <PageHeader
            bordered={false}
            padded={false}
            dense
            title={activeTable ?? t("data.tables")}
            actions={
              activeTable ? (
                <>
                  <Button
                    size="sm"
                    onClick={openAddPanel}
                    disabled={permissions.isReadOnly}
                  >
                    <Plus />
                    {t("data.add")}
                  </Button>
                  <div className="relative">
                    <Button
                      variant="outline"
                      size="icon-sm"
                      aria-label={t("data.tableSettings")}
                      title={t("data.tableSettings")}
                      onClick={(event) => {
                        event.stopPropagation();
                        setSettingsMenuOpen((value) => !value);
                      }}
                    >
                      <MoreVertical />
                    </Button>
                    {settingsMenuOpen ? (
                      <div
                        className="absolute top-full right-0 z-50 mt-1 flex w-44 flex-col rounded-lg border border-border bg-popover p-1 text-xs shadow-md"
                        onPointerDown={(event) => event.stopPropagation()}
                      >
                        <MenuButton
                          icon={<Code2 className="size-3.5" />}
                          label={t("data.customQuery")}
                          onClick={() => {
                            setCustomQueryOpen(true);
                            setCustomQueryOutput(null);
                            setSettingsMenuOpen(false);
                          }}
                        />
                        <MenuButton
                          icon={<Settings2 className="size-3.5" />}
                          label={t("data.schema")}
                          onClick={() => {
                            openSettings("schema");
                            setSettingsMenuOpen(false);
                          }}
                        />
                        <MenuButton
                          icon={<Settings2 className="size-3.5" />}
                          label={t("data.indexes")}
                          onClick={() => {
                            openSettings("indexes");
                            setSettingsMenuOpen(false);
                          }}
                        />
                        <MenuButton
                          icon={<Settings2 className="size-3.5" />}
                          label={t("data.metrics")}
                          onClick={() => {
                            openSettings("metrics");
                            setSettingsMenuOpen(false);
                          }}
                        />
                        <div className="my-1 h-px bg-border" />
                        <MenuButton
                          icon={<Trash2 className="size-3.5" />}
                          label={t("data.clearTable")}
                          destructive
                          onClick={() => {
                            setSettingsMenuOpen(false);
                            setClearOpen(true);
                          }}
                        />
                        <MenuButton
                          icon={<Trash2 className="size-3.5" />}
                          label={t("data.deleteTable")}
                          destructive
                          onClick={() => setSettingsMenuOpen(false)}
                        />
                      </div>
                    ) : null}
                  </div>
                </>
              ) : null
            }
          />

          {/* 移动端用下拉框代替左侧表列表。 */}
          <select
            aria-label={t("data.tables")}
            className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm lg:hidden"
            value={activeTable ?? ""}
            onChange={(event) => {
              void navigate({
                search: {
                  table: event.target.value,
                  ...(componentId ? { component: componentId } : {}),
                },
              });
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
              title={t("data.noTablesTitle")}
              description={t("data.noTablesDescription")}
            />
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <div ref={indexMenuRef} className="relative">
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={t("data.indexAria", { name: indexName })}
                    className="gap-1.5 font-mono text-xs"
                    onClick={() => setIndexMenuOpen((value) => !value)}
                  >
                    <Fingerprint />
                    {indexName}
                    <ChevronRight className="size-3 text-muted-foreground" />
                  </Button>
                  {indexMenuOpen ? (
                    <div className="absolute top-full left-0 z-50 mt-1 flex w-64 flex-col gap-1 rounded-lg border border-border bg-popover p-2 shadow-md">
                      <Input
                        autoFocus
                        className="h-8"
                        placeholder={t("data.searchIndexes")}
                        value={indexSearch}
                        onChange={(event) => setIndexSearch(event.target.value)}
                      />
                      <div className="flex max-h-56 flex-col overflow-y-auto">
                        {visibleIndexOptions.map((option) => (
                          <button
                            key={option.name}
                            type="button"
                            onClick={() => {
                              setIndexName(option.name);
                              setSortField(option.fields[0] ?? "_creationTime");
                              setSortOverride(false);
                              setOrder("desc");
                              setPage(0);
                              setIndexMenuOpen(false);
                              setIndexSearch("");
                            }}
                            className={`flex items-start justify-between gap-2 rounded px-2 py-1.5 text-left hover:bg-muted ${
                              option.name === indexName ? "bg-muted" : ""
                            }`}
                          >
                            <span className="flex flex-col">
                              <span className="font-mono text-xs">{option.name}</span>
                              <span className="font-mono text-[10px] text-muted-foreground">
                                {option.fields.join(", ")}
                              </span>
                            </span>
                            {option.name === indexName ? (
                              <span className="text-[10px] text-muted-foreground">✓</span>
                            ) : null}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={t("data.filterByCreationTime")}
                  className="gap-1.5 border-dashed font-mono text-xs text-muted-foreground"
                  onClick={() => addFilter("_creationTime")}
                >
                  <Filter />
                  _creationTime
                </Button>
                {filters.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1">
                    {filters.map((filter, index) => (
                      <div
                        key={`${filter.field}-${index}`}
                        className="relative inline-flex"
                      >
                        <Badge
                          variant="outline"
                          className="gap-1 rounded-sm border-dashed py-1"
                        >
                          <button
                            type="button"
                            className="inline-flex items-center gap-1"
                            onClick={() => {
                              setEditingFilter((current) =>
                                current === index ? null : index,
                              );
                              setFilterMenuOpen(false);
                            }}
                          >
                            <span className="font-mono">{filter.field}</span>
                            <span>{FILTER_OPS[filter.op].chip}</span>
                            <span className="font-mono">
                              {filterChipValue(filter, locale)}
                            </span>
                          </button>
                          <button
                            type="button"
                            aria-label={t("data.removeFilter", {
                              field: filter.field,
                            })}
                            onClick={() => {
                              setFilters((current) =>
                                current.filter((_, itemIndex) => itemIndex !== index),
                              );
                              setEditingFilter(null);
                            }}
                          >
                            <X className="size-3" />
                          </button>
                        </Badge>
                        {editingFilter === index ? (
                          <div className="absolute top-full left-0 z-50 mt-1 flex w-[27.75rem] flex-col gap-2 rounded-lg border border-border bg-popover p-3 text-xs shadow-lg">
                            <div className="flex items-center gap-2">
                              <span className="font-mono">{filter.field}</span>
                              <select
                                aria-label={t("data.operatorAria", {
                                  label: t(FILTER_OPS[filter.op].labelKey),
                                })}
                                className="h-7 rounded border border-input bg-background px-1 text-xs"
                                value={filter.op}
                                onChange={(event) => {
                                  const op = event.target.value as FilterOp;
                                  setFilters((current) =>
                                    current.map((item, itemIndex) => {
                                      if (itemIndex !== index) return item;
                                      return {
                                        ...item,
                                        op,
                                        // 切到类型过滤时补一个默认类型；切到
                                        // between 时上界先与下界保持一致。
                                        ...(op === "type" || op === "notType"
                                          ? {
                                              typeName:
                                                item.typeName ??
                                                defaultTypeName(item.kind),
                                            }
                                          : {}),
                                        ...(op === "between"
                                          ? { value2: item.value2 ?? item.value }
                                          : {}),
                                      };
                                    }),
                                  );
                                }}
                              >
                                {filterOpsForKind(filter.kind).map((op) => (
                                  <option key={op} value={op}>
                                    {t(FILTER_OPS[op].labelKey)}
                                  </option>
                                ))}
                              </select>
                            </div>
                            {filter.op === "type" || filter.op === "notType" ? (
                              <select
                                aria-label={t("data.type")}
                                className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs"
                                value={filter.typeName ?? defaultTypeName(filter.kind)}
                                onChange={(event) =>
                                  setFilters((current) =>
                                    current.map((item, itemIndex) =>
                                      itemIndex === index
                                        ? { ...item, typeName: event.target.value }
                                        : item,
                                    ),
                                  )
                                }
                              >
                                {FILTER_TYPES.map((type) => (
                                  <option key={type} value={type}>
                                    {type}
                                  </option>
                                ))}
                              </select>
                            ) : filter.op === "between" ? (
                              <div className="flex flex-col gap-1">
                                {filter.kind === "datetime" ? (
                                  <>
                                    <Input
                                      autoFocus
                                      type="datetime-local"
                                      step="1"
                                      className="h-8 w-full px-2 font-mono text-xs"
                                      value={filter.value}
                                      onChange={(event) =>
                                        setFilters((current) =>
                                          current.map((item, itemIndex) =>
                                            itemIndex === index
                                              ? {
                                                  ...item,
                                                  value: event.target.value,
                                                }
                                              : item,
                                          ),
                                        )
                                      }
                                    />
                                    <span className="text-muted-foreground">
                                      {t("data.and")}
                                    </span>
                                    <Input
                                      type="datetime-local"
                                      step="1"
                                      className="h-8 w-full px-2 font-mono text-xs"
                                      value={filter.value2 ?? ""}
                                      onChange={(event) =>
                                        setFilters((current) =>
                                          current.map((item, itemIndex) =>
                                            itemIndex === index
                                              ? {
                                                  ...item,
                                                  value2: event.target.value,
                                                }
                                              : item,
                                          ),
                                        )
                                      }
                                    />
                                  </>
                                ) : (
                                  <>
                                    <Input
                                      autoFocus
                                      type="number"
                                      className="h-8 w-full font-mono text-xs [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                                      value={filter.value}
                                      onChange={(event) =>
                                        setFilters((current) =>
                                          current.map((item, itemIndex) =>
                                            itemIndex === index
                                              ? {
                                                  ...item,
                                                  value: event.target.value,
                                                }
                                              : item,
                                          ),
                                        )
                                      }
                                    />
                                    <span className="py-0.5 text-muted-foreground">
                                      {t("data.and")}
                                    </span>
                                    <Input
                                      type="number"
                                      className="h-8 w-full font-mono text-xs [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                                      value={filter.value2 ?? ""}
                                      onChange={(event) =>
                                        setFilters((current) =>
                                          current.map((item, itemIndex) =>
                                            itemIndex === index
                                              ? {
                                                  ...item,
                                                  value2: event.target.value,
                                                }
                                              : item,
                                          ),
                                        )
                                      }
                                    />
                                  </>
                                )}
                              </div>
                            ) : filter.kind === "datetime" ? (
                              <Input
                                autoFocus
                                type="datetime-local"
                                step="1"
                                className="h-8 px-2 font-mono text-xs"
                                value={filter.value}
                                onChange={(event) =>
                                  setFilters((current) =>
                                    current.map((item, itemIndex) =>
                                      itemIndex === index
                                        ? { ...item, value: event.target.value }
                                        : item,
                                    ),
                                  )
                                }
                              />
                            ) : filter.kind === "number" ? (
                              <Input
                                autoFocus
                                type="number"
                                className="h-8 font-mono text-xs [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                                value={filter.value}
                                onChange={(event) =>
                                  setFilters((current) =>
                                    current.map((item, itemIndex) =>
                                      itemIndex === index
                                        ? { ...item, value: event.target.value }
                                        : item,
                                    ),
                                  )
                                }
                              />
                            ) : (
                              <Input
                                autoFocus
                                className="h-8 bg-background font-mono text-xs"
                                placeholder='"value"'
                                value={filter.value}
                                onChange={(event) =>
                                  setFilters((current) =>
                                    current.map((item, itemIndex) =>
                                      itemIndex === index
                                        ? { ...item, value: event.target.value }
                                        : item,
                                    ),
                                  )
                                }
                              />
                            )}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}

                <div className="relative">
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={t("data.addFilter")}
                    className="border-dashed text-muted-foreground"
                    disabled={filterFields.length === 0}
                    onClick={() => {
                      setFilterMenuOpen((value) => !value);
                      setEditingFilter(null);
                    }}
                  >
                    <Plus />
                    {t("data.addFilter")}
                  </Button>
                  {filterMenuOpen ? (
                    <div className="absolute top-full left-0 z-50 mt-1 flex w-52 flex-col rounded-lg border border-border bg-popover p-1 text-xs shadow-md">
                      <div className="relative p-1">
                        <Search className="pointer-events-none absolute top-1/2 left-3 size-3 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          autoFocus
                          className="h-7 pl-7 text-xs"
                          placeholder={t("data.filterBy")}
                          value={filterSearch}
                          onChange={(event) => setFilterSearch(event.target.value)}
                        />
                      </div>
                      <div className="flex max-h-64 flex-col overflow-y-auto">
                        {filterFields
                          .filter((field) =>
                            field
                              .toLowerCase()
                              .includes(filterSearch.trim().toLowerCase()),
                          )
                          .map((field) => (
                            <button
                              key={field}
                              type="button"
                              className="flex items-center justify-between rounded px-2 py-1.5 text-left hover:bg-muted"
                              onClick={() => addFilter(field)}
                            >
                              <span className="font-mono">{field}</span>
                              {indexedFilterFields.has(field) ? (
                                <ChevronRight className="size-3 text-muted-foreground" />
                              ) : null}
                            </button>
                          ))}
                      </div>
                    </div>
                  ) : null}
                </div>
                <div className="ml-auto flex items-center gap-2">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("data.sortOrder", {
                      order:
                        order === "desc" ? t("data.descending") : t("data.ascending"),
                    })}
                    title={t("data.sortOrder", {
                      order:
                        order === "desc" ? t("data.descending") : t("data.ascending"),
                    })}
                    onClick={() => {
                      setOrder((value) => (value === "desc" ? "asc" : "desc"));
                    }}
                  >
                    <ArrowUpDown />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("data.showHideFields")}
                    title={t("data.showHideFields")}
                    onClick={() => setFieldsOpen(true)}
                  >
                    <Eye />
                  </Button>
                  <span className="flex items-center gap-1 text-xs whitespace-nowrap text-muted-foreground">
                    <span className="font-semibold" title={docs.length.toLocaleString()}>
                      {docs.length.toLocaleString()}
                    </span>
                    {docs.length === 1 ? t("data.document") : t("data.documents")}
                    {/* 官方只在过滤后结果数不等于全表总数时追加 loaded；
                          并显示一个说明分页加载行为的提示图标。 */}
                    {filters.length > 0 && docs.length !== (totalForTable ?? 0)
                      ? t("data.loaded")
                      : null}
                    {filters.length > 0 ? (
                      <Info className="size-3" aria-label={t("data.filteredInfo")}>
                        <title>{t("data.filteredInfo")}</title>
                      </Info>
                    ) : null}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {selected.size > 0 ? (
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={permissions.isReadOnly}
                      onClick={() => setDeleteOpen(true)}
                    >
                      <Trash2 />
                      {t("data.deleteCount", { count: selected.size })}
                    </Button>
                  ) : null}
                </div>
              </div>

              {permissions.isReadOnly ? (
                <p className="text-xs text-amber-600 dark:text-amber-300">
                  {t("data.readOnly")}
                </p>
              ) : null}
              {actionError ? (
                <p className="text-sm text-destructive">
                  {t("data.actionFailed", { message: actionError })}
                </p>
              ) : null}

              {result === undefined ? (
                <TableSkeleton rows={6} />
              ) : filters.length > 0 && docs.length === 0 ? (
                // 官方在过滤结果为空时隐藏表头，只保留居中的提示与
                // “Clear filters”按钮；分页 / 列头都不再显示。
                <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
                  <p className="text-sm text-muted-foreground">{t("data.noDocsMatch")}</p>
                  <Button
                    size="sm"
                    onClick={() => {
                      setFilters([]);
                      setEditingFilter(null);
                    }}
                  >
                    {t("data.clearFilters")}
                  </Button>
                </div>
              ) : (
                <div className="overflow-hidden rounded-xl border border-border dark:border-white/20 [&_td]:border-r [&_td]:border-border [&_td:last-child]:border-r-0 [&_th]:border-r [&_th]:border-border [&_th:last-child]:border-r-0 dark:[&_td]:border-white/20 dark:[&_th]:border-white/20">
                  <Table className="table-fixed">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-8">
                          <Checkbox
                            aria-label={t("data.selectAllRows")}
                            checked={docs.length > 0 && selected.size === docs.length}
                            onCheckedChange={(checked: boolean) => {
                              setSelected(
                                checked ? new Set(docs.map((doc) => doc._id)) : new Set(),
                              );
                            }}
                          />
                        </TableHead>
                        <TableHead>
                          <HeaderMenuButton
                            field="_id"
                            sortField={sortField}
                            order={order}
                            onOpen={setColumnMenu}
                          />
                        </TableHead>
                        {columns.map((column) => (
                          <TableHead key={column}>
                            <HeaderMenuButton
                              field={column}
                              meta={fieldMetas.get(column)}
                              sortField={sortField}
                              order={order}
                              onOpen={setColumnMenu}
                            />
                          </TableHead>
                        ))}
                        <TableHead className="w-[12.5rem]">
                          <HeaderMenuButton
                            field="_creationTime"
                            sortField={sortField}
                            order={order}
                            onOpen={setColumnMenu}
                          />
                        </TableHead>
                        <TableHead className={panelOpen ? "w-0" : "w-[16.75rem]"} />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {docs.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={4 + columns.length} className="p-0">
                            <div className="flex flex-col items-center gap-3 py-16 text-center">
                              <div className="flex size-12 items-center justify-center rounded-xl bg-gradient-to-br from-fuchsia-500/20 to-sky-500/20 text-fuchsia-600 dark:text-fuchsia-300">
                                <Table2 className="size-6" />
                              </div>
                              <div className="flex flex-col gap-1">
                                <p className="text-base font-medium">
                                  {t("data.emptyTitle")}
                                </p>
                                <p className="text-sm text-muted-foreground">
                                  {t("data.emptyDescription")}
                                </p>
                              </div>
                              <div className="flex flex-wrap items-center justify-center gap-3">
                                <Button
                                  size="sm"
                                  onClick={openAddPanel}
                                  disabled={permissions.isReadOnly}
                                >
                                  <Plus />
                                  {t("data.addDocuments")}
                                </Button>
                                <a
                                  className="inline-flex items-center gap-1 text-sm text-primary underline-offset-4 hover:underline"
                                  href="https://docs.convex.dev/quickstart"
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  <ExternalLink className="size-3.5" />
                                  {t("data.followQuickstart")}
                                </a>
                              </div>
                            </div>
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
                                aria-label={t("data.selectRow", { id: doc._id })}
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
                            <TableCell
                              className="group relative max-w-64 overflow-hidden font-mono text-xs"
                              title={doc._id}
                            >
                              <button
                                type="button"
                                className="block max-w-full truncate text-left underline-offset-4 hover:underline"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  openEdit(doc);
                                }}
                              >
                                {doc._id}
                              </button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={t("data.cellActions")}
                                className="absolute top-1/2 right-1 -translate-y-1/2 opacity-0 group-hover:opacity-100 focus:opacity-100"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  const rect =
                                    event.currentTarget.getBoundingClientRect();
                                  setCellMenu({
                                    doc,
                                    field: "_id",
                                    x: rect.left,
                                    y: rect.bottom + 4,
                                  });
                                }}
                              >
                                <MoreVertical />
                              </Button>
                            </TableCell>
                            {columns.map((column) => {
                              const editing =
                                editingCell?.id === doc._id &&
                                editingCell.field === column;
                              const value = doc[column];
                              return (
                                <TableCell
                                  key={column}
                                  className="group relative max-w-64 truncate text-xs"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    if (!editing) beginCellEdit(doc, column);
                                  }}
                                  onContextMenu={(event) => {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    setCellMenu({
                                      doc,
                                      field: column,
                                      x: event.clientX,
                                      y: event.clientY,
                                    });
                                  }}
                                >
                                  {editing ? (
                                    <div
                                      className="flex items-center gap-1"
                                      onClick={(event) => event.stopPropagation()}
                                    >
                                      {typeof value === "boolean" ? (
                                        <select
                                          autoFocus
                                          className="h-7 min-w-24 rounded border border-ring bg-background px-1 text-xs outline-none"
                                          value={cellDraft}
                                          onChange={(event) =>
                                            setCellDraft(event.target.value)
                                          }
                                          onKeyDown={(event) => {
                                            if (event.key === "Enter")
                                              void commitCellEdit(doc);
                                            if (event.key === "Escape") {
                                              setEditingCell(null);
                                              setCellError(null);
                                            }
                                          }}
                                        >
                                          <option value="true">true</option>
                                          <option value="false">false</option>
                                        </select>
                                      ) : (
                                        <div className="flex w-full flex-col gap-0.5">
                                          <Textarea
                                            autoFocus
                                            rows={1}
                                            className="thin-scrollbar min-h-7 w-full resize-none px-1 py-0 font-mono text-xs"
                                            value={cellDraft}
                                            onChange={(event) =>
                                              setCellDraft(event.target.value)
                                            }
                                            onKeyDown={(event) => {
                                              if (event.key === "Escape") {
                                                event.preventDefault();
                                                setEditingCell(null);
                                                setCellError(null);
                                              } else if (
                                                event.key === "Enter" &&
                                                (event.metaKey || event.ctrlKey)
                                              ) {
                                                event.preventDefault();
                                                void commitCellEdit(doc);
                                              }
                                            }}
                                          />
                                          <span className="text-[9px] text-muted-foreground">
                                            {t("data.escToCancel")}
                                          </span>
                                        </div>
                                      )}
                                      <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        aria-label={t("data.openInEditor")}
                                        title={t("data.openInEditor")}
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={() => {
                                          setEditingCell(null);
                                          openEdit(doc);
                                        }}
                                      >
                                        <Maximize2 />
                                      </Button>
                                    </div>
                                  ) : (
                                    <span
                                      className={
                                        value === undefined
                                          ? "text-muted-foreground"
                                          : undefined
                                      }
                                    >
                                      {cellText(value)}
                                    </span>
                                  )}
                                  {editing && cellError ? (
                                    <span className="text-[10px] text-destructive">
                                      {cellError}
                                    </span>
                                  ) : null}
                                  {!editing ? (
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      aria-label={t("data.cellActions")}
                                      className="absolute top-1/2 right-1 -translate-y-1/2 opacity-0 group-hover:opacity-100 focus:opacity-100"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        const rect =
                                          event.currentTarget.getBoundingClientRect();
                                        setCellMenu({
                                          doc,
                                          field: column,
                                          x: rect.left,
                                          y: rect.bottom + 4,
                                        });
                                      }}
                                    >
                                      <MoreVertical />
                                    </Button>
                                  ) : null}
                                </TableCell>
                              );
                            })}
                            <TableCell className="group relative text-xs text-muted-foreground">
                              {formatTimestamp(doc._creationTime)}
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={t("data.cellActions")}
                                className="absolute top-1/2 right-1 -translate-y-1/2 opacity-0 group-hover:opacity-100 focus:opacity-100"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  const rect =
                                    event.currentTarget.getBoundingClientRect();
                                  setCellMenu({
                                    doc,
                                    field: "_creationTime",
                                    x: rect.left,
                                    y: rect.bottom + 4,
                                  });
                                }}
                              >
                                <MoreVertical />
                              </Button>
                            </TableCell>
                            <TableCell />
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </div>
              )}
            </>
          )}
        </div>

        {panelOpen ? (
          <aside className="flex min-h-[32rem] flex-col gap-3 self-start border-l border-border bg-background p-4 pb-16 lg:sticky lg:top-0 lg:h-dvh">
            <div className="flex items-start justify-between gap-2">
              <div className="flex flex-col gap-1">
                <h3 className="text-sm font-medium">
                  {addPanelOpen
                    ? t("data.addNewDocumentsTo", { table: activeTable ?? "" })
                    : settingsView === "schema"
                      ? t("data.schemaForTable", { table: activeTable ?? "" })
                      : settingsView === "indexes"
                        ? t("data.indexesForTable", { table: activeTable ?? "" })
                        : t("data.metricsForTable", { table: activeTable ?? "" })}
                </h3>
                {addPanelOpen ? (
                  <a
                    className="text-xs text-primary underline-offset-4 hover:underline"
                    href="https://docs.convex.dev/database/writing-data"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("data.learnEditing")}
                  </a>
                ) : null}
                {settingsView === "schema" ? (
                  <a
                    className="text-xs text-primary underline-offset-4 hover:underline"
                    href="https://docs.convex.dev/database/schemas"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("data.learnSchemas")}
                  </a>
                ) : null}
              </div>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("functions.closePanel")}
                title={t("functions.closePanel")}
                onClick={() => {
                  setAddPanelOpen(false);
                  setSettingsView(null);
                }}
              >
                <X />
              </Button>
            </div>

            {addPanelOpen ? (
              <>
                <CodeEditor
                  language="json"
                  height="calc(100dvh - 12rem)"
                  value={addDraft}
                  onChange={setAddDraft}
                />
                {addError ? <p className="text-sm text-destructive">{addError}</p> : null}
                <div className="flex justify-end">
                  <Button
                    onClick={() => void submitAdd()}
                    disabled={saving || permissions.isReadOnly}
                  >
                    {saving ? t("common.saving") : t("common.save")}
                  </Button>
                </div>
              </>
            ) : null}

            {settingsView === "schema" ? (
              <div className="flex min-h-0 flex-1 flex-col gap-3">
                <div className="flex gap-4 border-b border-border">
                  {(
                    [
                      ["saved", t("data.saved")],
                      ["generated", t("data.generated")],
                    ] as Array<["saved" | "generated", string]>
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setSchemaTab(value)}
                      className={`-mb-px border-b-2 px-1 pb-2 text-sm ${
                        schemaTab === value
                          ? "border-primary font-medium text-foreground"
                          : "border-transparent text-muted-foreground"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <p className="text-sm">
                  {t("data.schemaRepresentationBefore")}{" "}
                  <code className="font-mono">convex/schema.ts</code>
                  {t("data.schemaRepresentationAfter")}
                </p>
                <CodeEditor
                  language="javascript"
                  height="22rem"
                  readOnly
                  value={tableSchemaCode(activeTable ?? "", schemaTable?.documentType)}
                />
              </div>
            ) : null}

            {settingsView === "indexes" ? (
              <div className="flex flex-col gap-2">
                {(schemaTable?.indexes ?? []).map((index) => (
                  <div
                    key={index.indexDescriptor}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border p-2 text-xs"
                  >
                    <span className="font-mono">{index.indexDescriptor}</span>
                    <span className="text-muted-foreground">
                      {index.fields.join(", ")}
                    </span>
                  </div>
                ))}
                {(schemaTable?.indexes.length ?? 0) === 0 ? (
                  <p className="text-sm text-muted-foreground">{t("data.noIndexes")}</p>
                ) : null}
              </div>
            ) : null}

            {settingsView === "metrics" ? (
              <div className="grid gap-2 sm:grid-cols-3">
                <div className="rounded-lg border border-border p-2 text-xs">
                  <div className="text-muted-foreground">{t("data.metricDocuments")}</div>
                  <div className="font-mono">{(totalForTable ?? 0).toLocaleString()}</div>
                </div>
                <div className="rounded-lg border border-border p-2 text-xs">
                  <div className="text-muted-foreground">{t("data.metricFields")}</div>
                  <div className="font-mono">{allFields.length}</div>
                </div>
                <div className="rounded-lg border border-border p-2 text-xs">
                  <div className="text-muted-foreground">{t("data.metricIndexes")}</div>
                  <div className="font-mono">{schemaTable?.indexes.length ?? 0}</div>
                </div>
              </div>
            ) : null}
          </aside>
        ) : null}
      </div>

      {customQueryOpen ? (
        <div className="fixed inset-x-0 bottom-0 z-40 flex h-[46vh] flex-col border-t border-border bg-background shadow-2xl md:left-[8.125rem]">
          <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-4">
            <span className="text-sm font-medium">{t("data.functionInput")}</span>
            <div className="flex items-center gap-1">
              <span className="text-xs text-muted-foreground">{t("data.output")}</span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("functions.closePanel")}
                onClick={() => setCustomQueryOpen(false)}
              >
                <X />
              </Button>
            </div>
          </div>
          <div className="grid min-h-0 flex-1 grid-cols-2 divide-x divide-border">
            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
              <ComponentSelector
                value={componentId}
                onChange={setComponentId}
                className="w-full"
              />
              <select
                aria-label={t("runFunction.function")}
                className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm"
                value="custom"
                onChange={() => undefined}
              >
                <option value="custom">{t("data.customTestQuery")}</option>
              </select>
              <span className="text-xs text-muted-foreground">
                {t("data.customQueryPath")}
              </span>
              <Input
                value={customQueryPath}
                onChange={(event) => setCustomQueryPath(event.target.value)}
                placeholder="messages:list"
              />
              <span className="text-xs text-muted-foreground">
                {t("data.customQueryArgs")}
              </span>
              <CodeEditor
                language="json"
                height="10rem"
                value={customQueryArgs}
                onChange={setCustomQueryArgs}
              />
              <Button className="w-full" onClick={() => void runCustomQuery()}>
                <Code2 />
                {t("data.runCustomQuery")}
              </Button>
            </div>
            <div className="min-h-0 overflow-auto p-4">
              {customQueryOutput ? (
                <pre className="thin-scrollbar overflow-auto rounded-lg border border-border bg-muted/30 p-3 font-mono text-xs">
                  {customQueryOutput}
                </pre>
              ) : (
                <p className="text-sm italic text-muted-foreground">
                  {t("data.emptyResult")}
                </p>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {columnMenu ? (
        <div
          className="fixed z-50 flex w-52 flex-col rounded-lg border border-border bg-popover p-1 text-xs shadow-md"
          style={{
            left: Math.min(columnMenu.x, window.innerWidth - 220),
            top: Math.min(columnMenu.y, window.innerHeight - 240),
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {fieldMetas.get(columnMenu.field) ? (
            <div className="border-b border-border px-2 pt-1 pb-2">
              <div className="text-[11px] font-medium text-foreground">
                {fieldMetas.get(columnMenu.field)?.title}
              </div>
              <div className="font-mono text-[10px] text-muted-foreground">
                {columnMenu.field}
              </div>
              {fieldMetas.get(columnMenu.field)?.description ? (
                <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                  {fieldMetas.get(columnMenu.field)?.description}
                </p>
              ) : null}
            </div>
          ) : null}
          <MenuButton
            icon={<ArrowUp className="size-3.5" />}
            label={t("data.sortAscending")}
            onClick={() => {
              setSortField(columnMenu.field);
              setSortOverride(true);
              setOrder("asc");
              setColumnMenu(null);
            }}
          />
          <MenuButton
            icon={<ArrowDown className="size-3.5" />}
            label={t("data.sortDescending")}
            onClick={() => {
              setSortField(columnMenu.field);
              setSortOverride(true);
              setOrder("desc");
              setColumnMenu(null);
            }}
          />
          <MenuButton
            icon={<Copy className="size-3.5" />}
            label={t("data.copyFieldName")}
            onClick={() => {
              void navigator.clipboard.writeText(columnMenu.field).catch(() => undefined);
              setColumnMenu(null);
            }}
          />
          <MenuButton
            icon={<Filter className="size-3.5" />}
            label={t("data.filterByField")}
            onClick={() => {
              addFilter(columnMenu.field);
              setColumnMenu(null);
            }}
          />
          {columnMenu.field !== "_id" && columnMenu.field !== "_creationTime" ? (
            <MenuButton
              icon={<Columns3 className="size-3.5" />}
              label={t("data.hideField")}
              onClick={() => {
                setHiddenFields((current) => {
                  const next = new Set(current);
                  next.add(columnMenu.field);
                  return next;
                });
                setColumnMenu(null);
              }}
            />
          ) : null}
        </div>
      ) : null}

      {cellMenu ? (
        <div
          className="fixed z-50 flex w-56 flex-col rounded-lg border border-border bg-popover p-1 text-xs shadow-md"
          style={{
            left: Math.min(cellMenu.x, window.innerWidth - 240),
            top: Math.min(cellMenu.y, window.innerHeight - 320),
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <MenuButton
            icon={<Eye className="size-3.5" />}
            label={t("data.viewField", { field: cellMenu.field })}
            shortcut="Space"
            onClick={() => {
              openEdit(cellMenu.doc);
              setCellMenu(null);
            }}
          />
          <MenuButton
            icon={<Copy className="size-3.5" />}
            label={t("data.copyField", { field: cellMenu.field })}
            shortcut="⌘C"
            onClick={() => {
              void navigator.clipboard
                .writeText(cellText(cellMenu.doc[cellMenu.field]))
                .catch(() => undefined);
              setCellMenu(null);
            }}
          />
          <MenuButton
            icon={<Pencil className="size-3.5" />}
            label={t("data.editField", { field: cellMenu.field })}
            shortcut="↵"
            onClick={() => {
              beginCellEdit(cellMenu.doc, cellMenu.field);
              setCellMenu(null);
            }}
          />
          <MenuButton
            icon={<Filter className="size-3.5" />}
            label={t("data.filterByFieldValue", { field: cellMenu.field })}
            onClick={() => {
              const kind = filterKinds.get(cellMenu.field) ?? "string";
              const raw = cellMenu.doc[cellMenu.field];
              const value =
                kind === "string" || kind === "id"
                  ? JSON.stringify(String(raw ?? ""))
                  : kind === "datetime"
                    ? toDatetimeLocal(new Date(Number(raw)))
                    : String(raw ?? "");
              setEditingFilter(filters.length);
              setFilters((current) => [
                ...current,
                { field: cellMenu.field, kind, op: "eq", value },
              ]);
              setFilterMenuOpen(false);
              setCellMenu(null);
            }}
          />
          <div className="my-1 h-px bg-border" />
          <MenuButton
            icon={<Eye className="size-3.5" />}
            label={t("data.viewDocument")}
            shortcut="⇧Space"
            onClick={() => {
              openEdit(cellMenu.doc);
              setCellMenu(null);
            }}
          />
          <MenuButton
            icon={<Copy className="size-3.5" />}
            label={t("data.copyDocument")}
            shortcut="⇧⌘C"
            onClick={() => {
              void navigator.clipboard
                .writeText(stringifyJson(cellMenu.doc))
                .catch(() => undefined);
              setCellMenu(null);
            }}
          />
          <MenuButton
            icon={<Pencil className="size-3.5" />}
            label={t("data.editDocument")}
            shortcut="⇧↵"
            onClick={() => {
              openEdit(cellMenu.doc);
              setCellMenu(null);
            }}
          />
          <MenuButton
            icon={<Trash2 className="size-3.5" />}
            label={t("data.deleteDocument")}
            destructive
            onClick={() => {
              setSelected(new Set([cellMenu.doc._id]));
              setDeleteOpen(true);
              setCellMenu(null);
            }}
          />
        </div>
      ) : null}

      <Dialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("data.editDocumentTitle")}</DialogTitle>
            <DialogDescription>{t("data.editDocumentDescription")}</DialogDescription>
          </DialogHeader>
          <Textarea
            className="thin-scrollbar min-h-64 max-h-[50vh] overflow-auto font-mono text-xs"
            value={draft}
            spellCheck={false}
            onChange={(event) => setDraft(event.target.value)}
          />
          {permissions.isReadOnly ? (
            <p className="text-xs text-amber-600 dark:text-amber-300">
              {t("data.readOnlyNoSave")}
            </p>
          ) : null}
          {editorError ? <p className="text-sm text-destructive">{editorError}</p> : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditor(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              onClick={() => void saveDocument()}
              disabled={saving || permissions.isReadOnly}
            >
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={fieldsOpen} onOpenChange={setFieldsOpen}>
        <DialogContent className="w-[min(28rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>{t("data.showHideFieldsTitle")}</DialogTitle>
            <DialogDescription>{t("data.showHideFieldsDescription")}</DialogDescription>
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
              <p className="text-sm text-muted-foreground">{t("data.noVisibleFields")}</p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setHiddenFields(new Set())}>
              {t("data.showAll")}
            </Button>
            <Button onClick={() => setFieldsOpen(false)}>{t("data.done")}</Button>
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
        title={t(
          selected.size === 1
            ? "data.deleteConfirmTitle.one"
            : "data.deleteConfirmTitle.other",
          { count: selected.size },
        )}
        description={t("data.deleteConfirmDescription")}
        confirmLabel={t("common.delete")}
        destructive
        pending={busy}
        onConfirm={removeSelected}
      />
      <ConfirmDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        title={t("data.clearConfirmTitle", { table: activeTable ?? "" })}
        description={t("data.clearConfirmDescription", { table: activeTable ?? "" })}
        confirmLabel={t("data.clearTable")}
        destructive
        pending={busy}
        onConfirm={clearTable}
      />
    </>
  );

  /**
   * 官方 Add filter 的行为：点击字段立即创建过滤器并打开编辑器，
   * 默认值按字段类型决定（字符串 `""`、布尔 `false`、数值 `0`、
   * `_creationTime` 使用当前时间且默认 `≤`）。字段右侧箭头只表示
   * 该字段已有索引，并不是二级菜单。
   */
  function addFilter(field: string) {
    const kind = filterKinds.get(field) ?? "string";
    const op: FilterOp = kind === "datetime" ? "lte" : "eq";
    const now = toDatetimeLocal(new Date());
    const value =
      kind === "datetime"
        ? now
        : kind === "number"
          ? "0"
          : kind === "boolean"
            ? "false"
            : '""';
    setActionError(null);
    setEditingFilter(filters.length);
    setFilters((current) => [
      ...current,
      {
        field,
        kind,
        op,
        value,
        ...(kind === "datetime" ? { value2: now } : {}),
      },
    ]);
    setFilterMenuOpen(false);
    setFilterSearch("");
  }
}

function HeaderMenuButton({
  field,
  meta,
  sortField,
  order,
  onOpen,
}: {
  field: string;
  /** schema 里的字段标题 / 描述；悬停表头即可看到。 */
  meta?: { title: string; description?: string };
  sortField: string;
  order: "asc" | "desc";
  onOpen: (menu: { field: string; x: number; y: number }) => void;
}) {
  const active = sortField === field;
  return (
    <button
      type="button"
      title={meta ? [meta.title, meta.description].filter(Boolean).join("\n") : undefined}
      className="inline-flex items-center gap-1 hover:text-foreground"
      onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        onOpen({ field, x: rect.left, y: rect.bottom + 4 });
      }}
    >
      {field}
      {active ? (
        order === "desc" ? (
          <ArrowDown className="size-3" />
        ) : (
          <ArrowUp className="size-3" />
        )
      ) : null}
    </button>
  );
}

function MenuButton({
  icon,
  label,
  shortcut,
  destructive = false,
  disabled = false,
  title,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  shortcut?: string;
  destructive?: boolean;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`flex items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50 ${
        destructive ? "text-destructive" : ""
      }`}
    >
      {icon}
      <span className="flex-1">{label}</span>
      {shortcut ? (
        <span className="text-[10px] text-muted-foreground">{shortcut}</span>
      ) : null}
    </button>
  );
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
  const { t } = useI18n();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(28rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{t("data.createTableTitle")}</DialogTitle>
          <DialogDescription>{t("data.createTableDescription")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Label htmlFor="new-table-name">{t("data.tableName")}</Label>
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
            {t("common.cancel")}
          </Button>
          <Button onClick={() => void onSubmit()} disabled={!value.trim() || pending}>
            {pending ? t("data.creating") : t("data.create")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
