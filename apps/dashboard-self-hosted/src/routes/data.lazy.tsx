import { useRememberedTable } from "@vultro/dashboard-ui";
import { useDepartingRows } from "@vultro/ui/hooks/use-departing-rows";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { createLazyFileRoute } from "@tanstack/react-router";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CalendarDays,
  RotateCcw,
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
  GripVertical,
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
import { cn } from "@vultro/ui/lib/utils";
import { EmptyState, PageHeader } from "@/components/app-shell";
import { CodeEditor } from "@/components/code-editor";
import { ComponentSelector } from "@/components/component-selector";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DocumentEditor } from "@vultro/dashboard-ui";
import { PageSkeleton, TableSkeleton } from "@/components/ui-kit";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import { useDocumentChanges } from "@/lib/doc-changes";
import {
  clampColumnWidth,
  defaultColumnWidth,
  displayCellValue,
  EMPTY_LAYOUT,
  isDateLikeField,
  layoutStorageKey,
  mergeColumnOrder,
  readLayout,
  type TableLayout,
  writeLayout,
} from "@/lib/table-layout";
import { errorMessage, formatTimestamp, stringifyJson } from "@/lib/format";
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
 * Data page.
 *
 * Aligned with the official dashboard DataView:
 * - table list + search on the left, collapsing to a dropdown on mobile;
 * - multi-condition filters (eq / neq / comparison / contains / anyOf / noneOf);
 * - ascending / descending toggle, field show / hide, table settings;
 * - paginated browsing, JSON insert (arrays insert in bulk), edit, bulk delete, clear table.
 *
 * All writes go through `_system/frontend/*` system mutations and still pass through core
 * transactions and schema validation, never bypassing Vultro's write path.
 */
export const Route = createLazyFileRoute("/data")({
  component: DataPage,
});

type SystemMutation = (args: Record<string, unknown>) => Promise<unknown>;

type FilterOp =
  "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "between" | "type" | "notType";

/** Field type decides the available operators and value editor (the official UI keys off the runtime type). */
type FieldKind = "string" | "number" | "boolean" | "id" | "datetime";

interface AppliedFilter {
  field: string;
  /** Fixed when the filter is created so a schema change cannot switch the editor type mid-edit. */
  kind: FieldKind;
  op: FilterOp;
  /** Raw text in the editor; string fields store quoted JSON text. */
  value: string;
  /** Upper bound of "is between". */
  value2?: string;
  /** Type name selected by "is type" / "is not type". */
  typeName?: string;
}

/** Official operator labels and chip symbols; each field type takes a subset. */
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

/** String / boolean / Id fields support equality, ordering comparisons and type checks. */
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

/** Number and time fields support equality, range comparison and "is between". */
const NUMBER_FILTER_OPS: FilterOp[] = ["eq", "gt", "gte", "lt", "lte", "between"];

/** Full type set in the official "is type" dropdown. */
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

/** Type selected by default when "is type" opens, close to the official inference for the field. */
function defaultTypeName(kind: FieldKind): string {
  if (kind === "number" || kind === "datetime") return "number";
  if (kind === "boolean") return "boolean";
  if (kind === "id") return "id";
  return "string";
}

/** Turn a `Date` into the local time string `<input type="datetime-local">` expects. */
function toDatetimeLocal(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** The official chip uses a local time format like `2026/12/03 06:21:50`. */
function formatDatetimeLabel(raw: string): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** The server decodes with `JSON.parse(atob(filters))`, so encode the same way here. */
function encodeFilters(
  filters: AppliedFilter[],
  order: "asc" | "desc",
): string | undefined {
  // The sort direction travels inside this payload (the official protocol has no
  // separate `order` argument), so it must be sent even without filters: otherwise
  // clicking "sort ascending" on an unfiltered table would change nothing.
  if (filters.length === 0 && order === "desc") return undefined;
  // The official UI converts JSON to UTF-8 bytes before base64, so Chinese / emoji filter
  // values do not throw `InvalidCharacterError` the way a plain btoa would.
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

/** Convert editor text into a server-comparable value according to the field type. */
function parseFilterValue(raw: string, kind: FieldKind): unknown {
  if (kind === "number") return Number(raw || 0);
  if (kind === "boolean") return raw === "true";
  if (kind === "datetime") return new Date(raw).getTime();
  // String / Id use JSON literals; bare text typed by the user is also accepted, so a
  // missing quote does not silently break the whole filter.
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "string") return parsed;
  } catch {
    // Not JSON: treat it as a raw string.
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

/** Value shown in the chip: strings keep their quotes, times use the official local format. */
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
        // Keep the raw text the user typed.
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

/**
 * Viewport rectangle of the cell a floating editor is anchored to.
 *
 * The editor itself lives outside the table (see `CellEditor`), so it needs the
 * screen position of the cell rather than being nested inside it.
 */
interface CellAnchorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Every scrollable ancestor of `element`.
 *
 * The data grid scrolls vertically in its page container and horizontally in the
 * table wrapper, and scroll events do not bubble, so the floating cell editor has
 * to listen on each of those containers to stay anchored to its cell.
 */
function scrollAncestors(element: HTMLElement | null): HTMLElement[] {
  const ancestors: HTMLElement[] = [];
  for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (/(auto|scroll)/.test(style.overflowX + style.overflowY)) ancestors.push(node);
  }
  return ancestors;
}

/** Implicit editor width, so a narrow column still gets a comfortable input. */
const CELL_EDITOR_MIN_WIDTH = 320;
/** Height cap: a long JSON string scrolls inside the editor instead of growing forever. */
const CELL_EDITOR_MAX_HEIGHT = 240;
/** Gap kept between the floating editor and the viewport edges. */
const CELL_EDITOR_MARGIN = 8;

/** Matches the official table: strings quoted, missing fields shown as unset, everything else JSON. */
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
  const { permissions, target } = useDeployment();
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

  const activeTable = useRememberedTable(
    [target?.url ?? "", componentId],
    schema?.tables.map((table) => table.tableName),
    search.table,
  );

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

  // Switching tables returns to page one and clears filters / selection / hidden fields, so
  // document IDs and field names from the previous table are not carried over.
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

  // The page index must reset when filters change, otherwise it lands on a non-existent offset.
  const filterKey = useMemo(() => JSON.stringify(filters), [filters]);
  useEffect(() => {
    setPage(0);
  }, [filterKey, order]);

  // Clear the selection when paging or changing page size so "select all on this page" cannot include IDs from the previous page.
  useEffect(() => {
    setSelected(new Set());
  }, [page, pageSize]);

  const [sortField, setSortField] = useState("_creationTime");
  const [sortOverride, setSortOverride] = useState(false);
  const [indexName, setIndexName] = useState("by_creation_time");

  /*
   * Field the grid is really ordered by. Without an explicit header sort the order
   * comes from the selected index, so the header has to highlight that field rather
   * than the unused `sortField` state.
   */
  const activeSortField = useMemo(() => {
    if (sortOverride) return sortField;
    if (indexName === "by_id") return "_id";
    const index = schemaTable?.indexes.find(
      (entry) => entry.indexDescriptor === indexName,
    );
    return index?.fields[0] ?? "_creationTime";
  }, [sortOverride, sortField, indexName, schemaTable]);

  /**
   * Sort by one column, mirroring the official header button.
   *
   * Clicking the active column flips the direction; clicking another column sorts
   * by it while keeping the current direction. `_creationTime` needs no explicit
   * sort override because the default index already orders by it.
   */
  function sortByField(field: string) {
    if (field === activeSortField) {
      setOrder((current) => (current === "asc" ? "desc" : "asc"));
    }
    setSortField(field);
    setSortOverride(field !== "_creationTime");
  }
  const [indexMenuOpen, setIndexMenuOpen] = useState(false);
  const [indexSearch, setIndexSearch] = useState("");
  const indexMenuRef = useRef<HTMLDivElement>(null);

  const encodedFilters = encodeFilters(filters, order);
  const queryArgs = useMemo(() => {
    const args: Record<string, unknown> = {
      table: activeTable ?? "",
      paginationOpts: { numItems: pageSize, cursor: String(page * pageSize) },
      // The index determines full-table ordering on the server; the client only renders the current page.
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
  // The server already returns the current page sorted by index / column, so the client does not
  // sort again; otherwise the `_creationTime` tie-breaker order for equal values would be disturbed.
  const docs = result?.page ?? [];
  const displayRows = useDepartingRows(JSON.stringify(queryArgs), result?.page);

  /**
   * Live update highlighting.
   *
   * `useSystemQuery` is a real subscription, so a change made here, in another
   * tab or by a mutation elsewhere arrives as a new page. The hook diffs that
   * page against the previous one and reports new rows plus the fields that
   * changed, which the table renders as a short flash — the same feedback the
   * official Convex dashboard gives. `queryArgs` doubles as the scope key: a new
   * table / page / filter / sort is navigation, not an update, and must not flash.
   */
  const liveChanges = useDocumentChanges(JSON.stringify(queryArgs), result?.page);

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

  /*
   * Column layout: order, widths and the date / number toggle, persisted per table
   * in localStorage exactly like the official dashboard. Keeping it in one object
   * means a reset is a single write and the three controls cannot disagree.
   */
  const layoutKey = layoutStorageKey(componentId ?? null, activeTable ?? "");
  const [layout, setLayout] = useState<TableLayout>(EMPTY_LAYOUT);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  useEffect(() => {
    // A different table starts from its own saved layout.
    setLayout(readLayout(layoutKey));
  }, [layoutKey]);
  const updateLayout = (patch: Partial<TableLayout>) => {
    setLayout((current) => {
      const next = { ...current, ...patch };
      layoutRef.current = next;
      writeLayout(layoutKey, next);
      return next;
    });
  };

  // `_id` first and `_creationTime` last is the default order; the user may drag
  // any column anywhere and the saved order wins over the default.
  const defaultOrder = useMemo(() => ["_id", ...columns, "_creationTime"], [columns]);
  const gridColumns = useMemo(
    () => mergeColumnOrder(layout.order, defaultOrder),
    [layout.order, defaultOrder],
  );

  /** Fields whose values all look like timestamps on the current page. */
  const dateLikeFields = useMemo(() => {
    const fields = new Set<string>();
    for (const field of gridColumns) {
      if (isDateLikeField(field, docs)) fields.add(field);
    }
    return fields;
  }, [gridColumns, docs]);

  /** Whether a field is currently rendered as a date (explicit toggle or default). */
  function isDateField(field: string): boolean {
    const saved = layout.dates[field];
    if (saved !== undefined) return saved;
    return field === "_creationTime" || dateLikeFields.has(field);
  }

  function toggleDateField(field: string) {
    updateLayout({ dates: { ...layout.dates, [field]: !isDateField(field) } });
  }

  function columnWidth(field: string): number {
    return layout.widths[field] ?? defaultColumnWidth(field);
  }

  /**
   * Column reorder state.
   *
   * The drag itself is handled by @dnd-kit (pointer + keyboard sensors); the
   * wrapper only keeps the resize indicator line.
   */
  const tableWrapperRef = useRef<HTMLDivElement | null>(null);
  const [dropLine, setDropLine] = useState<number | null>(null);
  const [activeField, setActiveField] = useState<string | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function handleColumnDragStart(event: DragStartEvent) {
    setActiveField(String(event.active.id));
  }

  function handleColumnDragEnd(event: DragEndEvent) {
    setActiveField(null);
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = gridColumns.indexOf(String(active.id));
    const newIndex = gridColumns.indexOf(String(over.id));
    if (oldIndex < 0 || newIndex < 0) return;
    updateLayout({ order: arrayMove(gridColumns, oldIndex, newIndex) });
  }

  /**
   * Resize one column by dragging its trailing edge.
   *
   * The width follows the pointer through `setLayout`, but localStorage is only
   * written on pointer up: persisting on every move would serialise the whole
   * layout dozens of times per second.
   */
  function startColumnResize(field: string, event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = columnWidth(field);
    const onMove = (move: PointerEvent) => {
      const width = clampColumnWidth(startWidth + move.clientX - startX);
      setLayout((current) => {
        const next = { ...current, widths: { ...current.widths, [field]: width } };
        // Keep the ref in sync so the pointer-up write persists this width.
        layoutRef.current = next;
        return next;
      });
      // Same full-height accent line as a drag: the official grid marks the edge
      // being moved while the pointer is down.
      const wrapper = tableWrapperRef.current;
      const cell = wrapper?.querySelector(`th[data-field="${field}"]`);
      if (wrapper && cell) {
        const rect = cell.getBoundingClientRect();
        const box = wrapper.getBoundingClientRect();
        setDropLine(Math.round(rect.right - box.left + wrapper.scrollLeft) - 1);
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      writeLayout(layoutKey, layoutRef.current);
      setDropLine(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }
  // Official field menu order is fixed: _id, schema fields, _creationTime.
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
   * Field type table. The official UI derives operators and value editors from the type:
   * - `_id` -> Id (string editor);
   * - `_creationTime` -> time (datetime editor + is between);
   * - number / boolean / id in the schema follow the declared type;
   * - dynamic fields not covered by the schema are inferred from the first non-null value on the current page.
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

  /** Field metadata (Vultro `.meta()` extension) used for header tooltips / column menus. */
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
   * The arrow in the official Add filter means "this field has several filter entry points" and expands into a submenu
   * (Table scan / regular index / search index). Filters in this dashboard always use
   * scan, so only the official arrow rules in scan mode are mirrored:
   * - `_id` / `_creationTime` have system indexes;
   * - the first field of a regular index can create an index filter directly;
   * - a search index's searchField can switch to a search filter;
   * - a search index's filterFields only have an entry point when the current index is that search index,
   *   so scan mode shows no arrow by default (for example messages.author);
   * - vector indexes are not part of the official field filter menu and show no arrow.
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
  const [addError, setAddError] = useState<string | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [newTableName, setNewTableName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const [fieldsSearch, setFieldsSearch] = useState("");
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
  /*
   * Cell being edited. The editor floats above the table instead of living inside
   * the cell, so the state also carries the anchor rectangle (kept in sync on
   * scroll) and the DOM node it belongs to.
   */
  const [editingCell, setEditingCell] = useState<{
    id: string;
    field: string;
    rect: CellAnchorRect;
  } | null>(null);
  const cellAnchorRef = useRef<HTMLElement | null>(null);
  const [cellDraft, setCellDraft] = useState("");
  const [cellError, setCellError] = useState<string | null>(null);
  const [cellMenu, setCellMenu] = useState<{
    doc: DocumentValue;
    field: string;
    x: number;
    y: number;
    /** Cell the menu was opened from, so "Edit field" can anchor its editor. */
    anchor: HTMLElement | null;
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

  /**
   * Opens the floating editor for one primitive cell.
   *
   * Bound to a double click: a single click should stay a harmless way to browse
   * the grid, otherwise every click on a value starts typing into it.
   */
  function beginCellEdit(doc: DocumentValue, field: string, anchor: HTMLElement) {
    if (permissions.isReadOnly) return;
    const value = doc[field];
    if (value !== null && typeof value === "object") {
      // Object / array fields use the full JSON editor so a whole JSON blob is not crammed into a cell.
      openEdit(doc);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    cellAnchorRef.current = anchor;
    setEditingCell({
      id: doc._id,
      field,
      rect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
    });
    setCellDraft(value === null || value === undefined ? "" : String(value));
    setCellError(null);
  }

  /*
   * Re-measure the anchor cell while the editor is open: the table scrolls in both
   * directions, and a fixed overlay would otherwise stay behind on screen.
   */
  useEffect(() => {
    if (!editingCell) return;
    const measure = () => {
      const element = cellAnchorRef.current;
      if (!element) return;
      const rect = element.getBoundingClientRect();
      setEditingCell((current) =>
        current
          ? {
              ...current,
              rect: {
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
              },
            }
          : current,
      );
    };
    // Scroll events do not bubble, so a `window` listener never sees the table
    // scroll: the editor subscribes to every scrolling container around the cell.
    const scrollers = scrollAncestors(cellAnchorRef.current);
    for (const node of scrollers) {
      node.addEventListener("scroll", measure, { passive: true });
    }
    window.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      for (const node of scrollers) node.removeEventListener("scroll", measure);
      window.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
    // Only subscribe while an editor is open; the listeners write into the same
    // state entry, so their identity must not be part of the dependency list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingCell === null]);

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
    // The floating editor commits on Enter and on click-outside; writing a value
    // nobody changed would only add log noise and pointless live updates.
    if (JSON.stringify(value ?? null) === JSON.stringify(original ?? null)) {
      setEditingCell(null);
      setCellError(null);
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
    setAddError(null);
    setSettingsView(null);
    setAddPanelOpen(true);
  }

  /**
   * Insert the documents prepared by {@link DocumentEditor}.
   *
   * The editor already parsed and validated the form / JSON, so this only forwards
   * the result: one document from the form, one or many from a JSON array.
   */
  async function submitAdd(documents: Record<string, unknown>[]) {
    if (!activeTable) return;
    setSaving(true);
    setAddError(null);
    try {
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
    setEditorError(null);
  }

  /** Replace one document with the version produced by the document editor. */
  async function saveDocument(document: Record<string, unknown>) {
    if (!editor || !activeTable) return;
    setSaving(true);
    setEditorError(null);
    try {
      await replaceDocument({
        id: editor.doc._id,
        ...(componentId ? { componentId } : {}),
        document: {
          ...document,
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

  /*
   * Field name shown in the cell menu: the schema title when the field has one, so
   * the menu reads "Message body" instead of "body". The raw key stays visible in
   * the column menu and in the grid header tooltip.
   */
  const cellMenuFieldLabel = cellMenu
    ? (fieldMetas.get(cellMenu.field)?.title ?? cellMenu.field)
    : "";
  /** Schema title of any field, for menu labels that are not the open cell's. */
  const cellMenuFieldLabelOf = (field: string) => fieldMetas.get(field)?.title ?? field;

  /*
   * Document behind the floating cell editor. A live update can remove the row
   * while its cell is open, in which case there is nothing left to patch.
   */
  const editingDocument =
    editingCell === null
      ? null
      : (docs.find((doc) => doc._id === editingCell.id) ?? null);

  return (
    <>
      <div
        className={
          // Three columns only from the custom `3xl` breakpoint (1600px, declared in
          // styles.css). At 1024px the fixed 23.625rem table list plus a 32rem panel
          // left the data grid 0px wide and hid the table entirely; below `3xl` the
          // panel is a drawer (see below) and the table keeps the content width.
          panelOpen
            ? "bg-background 3xl:grid-cols-[20rem_minmax(0,1fr)_26rem] grid min-h-dvh gap-0 lg:grid-cols-[20rem_minmax(0,1fr)]"
            : "bg-background grid min-h-dvh gap-0 lg:grid-cols-[20rem_minmax(0,1fr)] 2xl:grid-cols-[23.625rem_minmax(0,1fr)]"
        }
      >
        {/* The table list is a sidebar from `lg` up; phones use the table <select> in the toolbar instead. */}
        <aside className="border-border bg-muted/30 hidden flex-col gap-2 border-r px-3 py-4 lg:flex">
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
            <h3 className="text-muted-foreground text-xs font-semibold">
              {t("data.tables")}
            </h3>
            <div className="relative">
              <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
              <Input
                aria-label={t("data.searchTables")}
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
                className={`hover:bg-muted flex items-center justify-between gap-2 rounded px-2 py-1.5 text-left font-mono text-xs ${
                  table.tableName === activeTable
                    ? "bg-muted text-foreground font-medium"
                    : "text-muted-foreground"
                }`}
              >
                <span className="truncate">{table.tableName}</span>
                <span className="text-[10px]">{table.indexes.length} idx</span>
              </button>
            ))}
            {filteredTables.length === 0 ? (
              <p className="text-muted-foreground px-2 py-2 text-xs">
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

        <div className="flex min-w-0 flex-col gap-3 px-4 pt-2 pb-6 sm:pr-6 sm:pl-8">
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
                        className="border-border bg-popover absolute top-full right-0 z-50 mt-1 flex w-44 flex-col rounded-lg border p-1 text-xs"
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
                        <div className="bg-border my-1 h-px" />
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

          {/* Dropdown instead of the left table list on mobile. */}
          <select
            aria-label={t("data.tables")}
            className="border-input bg-muted h-8 rounded-sm border px-2 text-sm lg:hidden"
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
                    <ChevronRight className="text-muted-foreground size-3" />
                  </Button>
                  {indexMenuOpen ? (
                    <div className="border-border bg-popover absolute top-full left-0 z-50 mt-1 flex w-64 flex-col gap-1 rounded-lg border p-2">
                      <Input
                        autoFocus
                        aria-label={t("data.searchIndexes")}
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
                            className={`hover:bg-muted flex items-start justify-between gap-2 rounded px-2 py-1.5 text-left ${
                              option.name === indexName ? "bg-muted" : ""
                            }`}
                          >
                            <span className="flex flex-col">
                              <span className="font-mono text-xs">{option.name}</span>
                              <span className="text-muted-foreground font-mono text-[10px]">
                                {option.fields.join(", ")}
                              </span>
                            </span>
                            {option.name === indexName ? (
                              <span className="text-muted-foreground text-[10px]">✓</span>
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
                  className="text-muted-foreground gap-1.5 border-dashed font-mono text-xs"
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
                            {/* Schema title instead of the raw key, with the key as
                                the tooltip; the chip is the most-read label in the bar. */}
                            <span title={filter.field}>
                              {fieldMetas.get(filter.field)?.title ?? filter.field}
                            </span>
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
                          // `min(27.75rem, 100vw - 2rem)`: the filter editor is anchored to the
                          // chip, so on a phone a fixed width would push it off the screen.
                          <div className="border-border bg-popover absolute top-full left-0 z-50 mt-1 flex w-[min(27.75rem,calc(100vw-2rem))] flex-col gap-2 rounded-lg border p-3 text-xs">
                            <div className="flex items-center gap-2">
                              <span title={filter.field}>
                                {fieldMetas.get(filter.field)?.title ?? filter.field}
                              </span>
                              <select
                                aria-label={t("data.operatorAria", {
                                  label: t(FILTER_OPS[filter.op].labelKey),
                                })}
                                className="border-input bg-background h-7 rounded border px-1 text-xs"
                                value={filter.op}
                                onChange={(event) => {
                                  const op = event.target.value as FilterOp;
                                  setFilters((current) =>
                                    current.map((item, itemIndex) => {
                                      if (itemIndex !== index) return item;
                                      return {
                                        ...item,
                                        op,
                                        // Switching to a type filter fills in a default type; switching to
                                        // between first keeps the upper bound equal to the lower bound.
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
                                className="border-input bg-background h-8 rounded-md border px-2 font-mono text-xs"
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
                                      className="h-8 w-full [appearance:textfield] font-mono text-xs [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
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
                                    <span className="text-muted-foreground py-0.5">
                                      {t("data.and")}
                                    </span>
                                    <Input
                                      type="number"
                                      className="h-8 w-full [appearance:textfield] font-mono text-xs [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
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
                                className="h-8 [appearance:textfield] font-mono text-xs [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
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
                                className="bg-background h-8 font-mono text-xs"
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
                    className="text-muted-foreground border-dashed"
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
                    <div className="border-border bg-popover absolute top-full left-0 z-50 mt-1 flex w-52 flex-col rounded-lg border p-1 text-xs">
                      <div className="relative p-1">
                        <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-3 -translate-y-1/2" />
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
                          // Search matches the raw key *and* the schema title, so a
                          // user who only ever sees "Message body" can still find it.
                          .filter((field) => {
                            const query = filterSearch.trim().toLowerCase();
                            if (!query) return true;
                            const title = fieldMetas.get(field)?.title ?? "";
                            return (
                              field.toLowerCase().includes(query) ||
                              title.toLowerCase().includes(query)
                            );
                          })
                          .map((field) => (
                            <button
                              key={field}
                              type="button"
                              title={fieldMetas.get(field)?.description ?? field}
                              className="hover:bg-muted flex items-center justify-between rounded px-2 py-1.5 text-left"
                              onClick={() => addFilter(field)}
                            >
                              <span>{fieldMetas.get(field)?.title ?? field}</span>
                              {indexedFilterFields.has(field) ? (
                                <ChevronRight className="text-muted-foreground size-3" />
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
                  <span className="text-muted-foreground flex items-center gap-1 text-xs whitespace-nowrap">
                    <span className="font-semibold" title={docs.length.toLocaleString()}>
                      {docs.length.toLocaleString()}
                    </span>
                    {docs.length === 1 ? t("data.document") : t("data.documents")}
                    {/* The official UI appends loaded only when the filtered count differs from the
                          total table count, and shows a hint icon explaining pagination behaviour. */}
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
                <p className="text-destructive text-sm">
                  {t("data.actionFailed", { message: actionError })}
                </p>
              ) : null}

              {result === undefined ? (
                <TableSkeleton rows={6} />
              ) : filters.length > 0 && displayRows.visible.length === 0 ? (
                // The official UI hides the header when the filtered result is empty, keeping only the
                // centred hint and the "Clear filters" button; pagination / column headers disappear too.
                <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
                  <p className="text-muted-foreground text-sm">{t("data.noDocsMatch")}</p>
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
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  onDragStart={handleColumnDragStart}
                  onDragEnd={handleColumnDragEnd}
                  onDragCancel={() => setActiveField(null)}
                >
                  <div
                    ref={tableWrapperRef}
                    className="border-border [&_td]:border-border [&_th]:border-border relative overflow-x-auto rounded-lg border dark:border-white/20 [&_td]:border-r dark:[&_td]:border-white/20 [&_td:last-child]:border-r-0 [&_th]:border-r dark:[&_th]:border-white/20 [&_th:last-child]:border-r-0"
                  >
                    {/*
                      `table-fixed` keeps column widths stable while sorting, but
                      with a narrow content pane the fixed header cells (200px sort
                      button + checkbox) would squeeze the data columns to 0px. A
                      min-width makes the wrapper scroll horizontally instead.
                    */}
                    {/* Drop / resize indicator: the official grid draws a full-height
                      2px accent line at the right edge of the column, not a highlight
                      around the header cell. It lives in the scrolling wrapper so it
                      spans header and rows and follows horizontal scrolling. */}
                    {dropLine !== null ? (
                      <div
                        aria-hidden
                        className="bg-info pointer-events-none absolute inset-y-0 z-30 w-0.5"
                        style={{ left: dropLine }}
                      />
                    ) : null}
                    <Table className="min-w-[720px] table-fixed">
                      {/* Explicit widths: the resize handle writes into `layout.widths`,
                        and `table-fixed` needs a colgroup to honour them. */}
                      <colgroup>
                        <col style={{ width: 32 }} />
                        {gridColumns.map((field) => (
                          <col key={field} style={{ width: columnWidth(field) }} />
                        ))}
                        <col />
                      </colgroup>
                      <TableHeader>
                        <SortableContext
                          items={gridColumns}
                          strategy={horizontalListSortingStrategy}
                        >
                          <TableRow>
                            <TableHead className="w-8">
                              <Checkbox
                                aria-label={t("data.selectAllRows")}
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
                            {gridColumns.map((field) => (
                              <SortableColumnHeader
                                key={field}
                                field={field}
                                meta={fieldMetas.get(field)}
                                width={columnWidth(field)}
                                sortField={activeSortField}
                                order={order}
                                isDateLike={
                                  field !== "_creationTime" && dateLikeFields.has(field)
                                }
                                isDate={isDateField(field)}
                                onSort={() => sortByField(field)}
                                onToggleDate={() => toggleDateField(field)}
                                onOpen={setColumnMenu}
                                onResize={(event) => startColumnResize(field, event)}
                              />
                            ))}
                            {/* Slack column: absorbs the space the fixed widths leave
                            unused, so the table still fills its container instead of
                            showing a blank strip, and collapses to zero once the
                            columns need to scroll. */}
                            <TableHead />
                          </TableRow>
                        </SortableContext>
                      </TableHeader>
                      <TableBody>
                        {displayRows.visible.length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={gridColumns.length + 2} className="p-0">
                              <div className="flex flex-col items-center gap-3 py-16 text-center">
                                <div className="bg-muted text-foreground flex size-12 items-center justify-center rounded-lg">
                                  <Table2 className="size-6" />
                                </div>
                                <div className="flex flex-col gap-1">
                                  <p className="text-base font-medium">
                                    {t("data.emptyTitle")}
                                  </p>
                                  <p className="text-muted-foreground text-sm">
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
                                    className="text-primary inline-flex items-center gap-1 text-sm underline-offset-4 hover:underline"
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
                          displayRows.visible.map((doc) => (
                            <TableRow
                              key={doc._id}
                              inert={displayRows.exiting.has(doc._id)}
                              className={cn(
                                "live-row cursor-pointer",
                                displayRows.exiting.has(doc._id) && "departing-row",
                                liveChanges.added.has(doc._id) && "live-flash",
                              )}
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
                              {gridColumns.map((column) => {
                                const value = doc[column];
                                const editing =
                                  editingCell?.id === doc._id &&
                                  editingCell.field === column;
                                // A live update flashes only the fields that really changed.
                                const changed =
                                  liveChanges.fields.get(doc._id)?.has(column) ?? false;
                                // Objects and arrays are edited in the document editor, so
                                // they do not advertise double-click editing.
                                const inlineEditable =
                                  value === null || typeof value !== "object";
                                // `_creationTime` is managed by the database and `_id` has
                                // its own link cell, so neither starts the inline editor.
                                const cellEditable =
                                  column !== "_id" &&
                                  column !== "_creationTime" &&
                                  inlineEditable;
                                const asDate = isDateField(column);
                                const openCellMenu = (
                                  event: ReactMouseEvent<HTMLElement>,
                                ) => {
                                  event.stopPropagation();
                                  const rect =
                                    event.currentTarget.getBoundingClientRect();
                                  setCellMenu({
                                    doc,
                                    field: column,
                                    x: rect.left,
                                    y: rect.bottom + 4,
                                    anchor: event.currentTarget.closest("td"),
                                  });
                                };
                                return (
                                  <TableCell
                                    key={column}
                                    data-field={column}
                                    title={
                                      column === "_id"
                                        ? doc._id
                                        : cellEditable && !permissions.isReadOnly
                                          ? t("data.cellDoubleClickHint")
                                          : undefined
                                    }
                                    className={cn(
                                      "live-cell group relative max-w-64 truncate text-xs",
                                      (column === "_id" || column === "_creationTime") &&
                                        "font-mono",
                                      changed && "live-flash",
                                      // Outline the cell the floating editor belongs to;
                                      // the overlay is wider than the column, so the tie
                                      // between them needs to stay visible.
                                      editing &&
                                        "outline-ring outline-1 -outline-offset-2",
                                      activeField === column && "opacity-40",
                                    )}
                                    onClick={(event) => {
                                      // A single click only selects: editing starts on a
                                      // double click, so browsing the grid never opens an
                                      // editor by accident.
                                      event.stopPropagation();
                                    }}
                                    onDoubleClick={(event) => {
                                      if (!cellEditable) return;
                                      event.stopPropagation();
                                      beginCellEdit(doc, column, event.currentTarget);
                                    }}
                                    onContextMenu={(event) => {
                                      event.preventDefault();
                                      event.stopPropagation();
                                      setCellMenu({
                                        doc,
                                        field: column,
                                        x: event.clientX,
                                        y: event.clientY,
                                        anchor: event.currentTarget,
                                      });
                                    }}
                                  >
                                    {column === "_id" ? (
                                      <Button
                                        type="button"
                                        variant="link"
                                        className="block h-auto max-w-full truncate p-0 text-left text-xs"
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          openEdit(doc);
                                        }}
                                      >
                                        {doc._id}
                                      </Button>
                                    ) : (
                                      <span
                                        className={cn(
                                          value === undefined && "text-muted-foreground",
                                          (column === "_creationTime" || asDate) &&
                                            "text-muted-foreground",
                                        )}
                                      >
                                        {displayCellValue(value, asDate, formatTimestamp)}
                                      </span>
                                    )}
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      aria-label={t("data.cellActionsFor", {
                                        field: column,
                                        id: doc._id,
                                      })}
                                      className="absolute top-1/2 right-1 -translate-y-1/2 opacity-0 group-hover:opacity-100 focus:opacity-100"
                                      onClick={openCellMenu}
                                    >
                                      <MoreVertical />
                                    </Button>
                                  </TableCell>
                                );
                              })}
                              <TableCell />
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </Table>
                  </div>
                  <DragOverlay dropAnimation={null}>
                    {activeField ? (
                      <div
                        className="border-border bg-card overflow-hidden rounded-md border shadow-xl"
                        style={{
                          width: Math.min(Math.max(columnWidth(activeField), 120), 320),
                        }}
                      >
                        <div className="border-border flex h-10 items-center border-b px-3 text-[12px] font-medium">
                          {fieldMetas.get(activeField)?.title ?? activeField}
                        </div>
                        {docs.slice(0, 8).map((doc) => (
                          <div
                            key={doc._id}
                            className="border-border text-muted-foreground flex h-10 items-center border-b px-3 text-xs last:border-0"
                          >
                            <span className="truncate">
                              {displayCellValue(
                                doc[activeField],
                                isDateField(activeField),
                                formatTimestamp,
                              )}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </DragOverlay>
                </DndContext>
              )}
            </>
          )}
        </div>

        {/*
          Floating cell editor. It is a sibling of the table rather than a child of
          the cell: the grid scrolls in both directions, so an input inside a cell
          would be clipped by the scroll container and could never be wider than
          its column.
        */}
        {editingCell && editingDocument ? (
          <CellEditor
            rect={editingCell.rect}
            field={editingCell.field}
            value={cellDraft}
            boolean={typeof editingDocument[editingCell.field] === "boolean"}
            error={cellError}
            onChange={setCellDraft}
            onSave={() => void commitCellEdit(editingDocument)}
            onCancel={() => {
              setEditingCell(null);
              setCellError(null);
            }}
            onOpenDocument={() => {
              setEditingCell(null);
              setCellError(null);
              openEdit(editingDocument);
            }}
          />
        ) : null}

        {/*
          The document / schema panel is a drawer up to `3xl` and a sticky third
          column above it. A drawer keeps the table usable on tablets and laptops,
          where three columns cannot coexist with a readable data grid.
        */}
        {panelOpen ? (
          <button
            type="button"
            aria-label={t("functions.closePanel")}
            className="3xl:hidden fixed inset-0 z-40 cursor-default bg-black/40"
            onClick={() => {
              setAddPanelOpen(false);
              setSettingsView(null);
            }}
          />
        ) : null}
        {panelOpen ? (
          <aside className="border-border bg-background 3xl:static 3xl:z-auto 3xl:h-dvh 3xl:w-auto 3xl:self-start 3xl:overflow-visible 3xl:pb-16 fixed inset-y-0 right-0 z-50 flex w-[min(26rem,100vw)] flex-col gap-3 overflow-y-auto border-l p-4 pb-16">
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
                    className="text-primary text-xs underline-offset-4 hover:underline"
                    href="https://docs.convex.dev/database/writing-data"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("data.learnEditing")}
                  </a>
                ) : null}
                {settingsView === "schema" ? (
                  <a
                    className="text-primary text-xs underline-offset-4 hover:underline"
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
              <DocumentEditor
                documentType={schemaTable?.documentType}
                initial={{}}
                hasSchema={schemaTable !== undefined}
                allowArray
                submitLabel={t("common.save")}
                error={addError}
                saving={saving}
                readOnly={permissions.isReadOnly}
                jsonTemplate={templateForTable(schemaTable)}
                locale={locale}
                onSubmit={(documents) => void submitAdd(documents)}
              />
            ) : null}

            {settingsView === "schema" ? (
              <div className="flex min-h-0 flex-1 flex-col gap-3">
                <div className="border-border flex gap-4 border-b">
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
                          ? "border-primary text-foreground font-medium"
                          : "text-muted-foreground border-transparent"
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
                    className="border-border flex items-center justify-between gap-2 rounded-lg border p-2 text-xs"
                  >
                    <span className="font-mono">{index.indexDescriptor}</span>
                    <span className="text-muted-foreground">
                      {index.fields.join(", ")}
                    </span>
                  </div>
                ))}
                {(schemaTable?.indexes.length ?? 0) === 0 ? (
                  <p className="text-muted-foreground text-sm">{t("data.noIndexes")}</p>
                ) : null}
              </div>
            ) : null}

            {settingsView === "metrics" ? (
              <div className="grid gap-2 sm:grid-cols-3">
                <div className="border-border rounded-lg border p-2 text-xs">
                  <div className="text-muted-foreground">{t("data.metricDocuments")}</div>
                  <div className="font-mono">{(totalForTable ?? 0).toLocaleString()}</div>
                </div>
                <div className="border-border rounded-lg border p-2 text-xs">
                  <div className="text-muted-foreground">{t("data.metricFields")}</div>
                  <div className="font-mono">{allFields.length}</div>
                </div>
                <div className="border-border rounded-lg border p-2 text-xs">
                  <div className="text-muted-foreground">{t("data.metricIndexes")}</div>
                  <div className="font-mono">{schemaTable?.indexes.length ?? 0}</div>
                </div>
              </div>
            ) : null}
          </aside>
        ) : null}
      </div>

      {customQueryOpen ? (
        <div className="border-border bg-background fixed inset-x-0 bottom-0 z-40 flex h-[46vh] flex-col border-t md:left-[9.75rem]">
          <div className="border-border flex h-10 shrink-0 items-center justify-between border-b px-4">
            <span className="text-sm font-medium">{t("data.functionInput")}</span>
            <div className="flex items-center gap-1">
              <span className="text-muted-foreground text-xs">{t("data.output")}</span>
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
          <div className="divide-border grid min-h-0 flex-1 grid-cols-2 divide-x">
            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
              <ComponentSelector
                value={componentId}
                onChange={setComponentId}
                className="w-full"
              />
              <select
                aria-label={t("runFunction.function")}
                className="border-input bg-muted h-8 rounded-sm border px-2 text-sm"
                value="custom"
                onChange={() => undefined}
              >
                <option value="custom">{t("data.customTestQuery")}</option>
              </select>
              <span className="text-muted-foreground text-xs">
                {t("data.customQueryPath")}
              </span>
              <Input
                value={customQueryPath}
                onChange={(event) => setCustomQueryPath(event.target.value)}
                placeholder="messages:list"
              />
              <span className="text-muted-foreground text-xs">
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
                <pre className="thin-scrollbar border-border bg-muted/30 overflow-auto rounded-lg border p-3 font-mono text-xs">
                  {customQueryOutput}
                </pre>
              ) : (
                <p className="text-muted-foreground text-sm italic">
                  {t("data.emptyResult")}
                </p>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {columnMenu ? (
        <div
          className="border-border bg-popover fixed z-50 flex w-52 flex-col rounded-lg border p-1 text-xs"
          style={{
            left: Math.min(columnMenu.x, window.innerWidth - 220),
            top: Math.min(columnMenu.y, window.innerHeight - 240),
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {fieldMetas.get(columnMenu.field) ? (
            <div className="border-border border-b px-2 pt-1 pb-2">
              <div className="text-foreground text-[11px] font-medium">
                {fieldMetas.get(columnMenu.field)?.title}
              </div>
              <div className="text-muted-foreground font-mono text-[10px]">
                {columnMenu.field}
              </div>
              {fieldMetas.get(columnMenu.field)?.description ? (
                <p className="text-muted-foreground mt-0.5 text-[11px] leading-snug">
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
          {columnMenu.field !== "_id" && columnMenu.field !== "_creationTime" ? (
            <MenuButton
              icon={<Code2 className="size-3.5" />}
              label={t("data.viewSchemaForField", {
                field: cellMenuFieldLabelOf(columnMenu.field),
              })}
              onClick={() => {
                setSettingsView("schema");
                setAddPanelOpen(false);
                setColumnMenu(null);
              }}
            />
          ) : null}
          <div className="bg-border my-1 h-px" />
          {/* Order, widths and date toggles are display-only preferences, so the
              escape hatch sits right where they were changed. */}
          <MenuButton
            icon={<RotateCcw className="size-3.5" />}
            label={t("data.resetColumns")}
            onClick={() => {
              updateLayout({ order: [], widths: {}, dates: {} });
              setColumnMenu(null);
            }}
          />
        </div>
      ) : null}

      {cellMenu ? (
        <div
          className="border-border bg-popover fixed z-50 flex w-56 flex-col rounded-lg border p-1 text-xs"
          style={{
            left: Math.min(cellMenu.x, window.innerWidth - 240),
            top: Math.min(cellMenu.y, window.innerHeight - 320),
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <MenuButton
            icon={<Eye className="size-3.5" />}
            label={t("data.viewField", { field: cellMenuFieldLabel })}
            shortcut="Space"
            onClick={() => {
              openEdit(cellMenu.doc);
              setCellMenu(null);
            }}
          />
          <MenuButton
            icon={<Copy className="size-3.5" />}
            label={t("data.copyField", { field: cellMenuFieldLabel })}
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
            label={t("data.editField", { field: cellMenuFieldLabel })}
            shortcut="↵"
            onClick={() => {
              const anchor = cellMenu.anchor;
              setCellMenu(null);
              if (anchor?.isConnected) {
                beginCellEdit(cellMenu.doc, cellMenu.field, anchor);
              }
            }}
          />
          <MenuButton
            icon={<Filter className="size-3.5" />}
            label={t("data.filterByFieldValue", { field: cellMenuFieldLabel })}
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
          <div className="bg-border my-1 h-px" />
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
          <DocumentEditor
            // A different document must start from a clean form state.
            key={editor?.doc._id ?? "none"}
            documentType={schemaTable?.documentType}
            initial={editor?.doc ?? {}}
            hasSchema={schemaTable !== undefined}
            submitLabel={t("common.save")}
            error={editorError}
            saving={saving}
            readOnly={permissions.isReadOnly}
            locale={locale}
            onSubmit={(documents) => void saveDocument(documents[0] ?? {})}
            onCancel={() => setEditor(null)}
          />
        </DialogContent>
      </Dialog>

      <Dialog open={fieldsOpen} onOpenChange={setFieldsOpen}>
        <DialogContent className="w-[min(28rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>{t("data.showHideFieldsTitle")}</DialogTitle>
            <DialogDescription>{t("data.showHideFieldsDescription")}</DialogDescription>
          </DialogHeader>
          {/* The official dialog has a search box: a table with twenty fields is
              otherwise a long scroll just to toggle one column. */}
          <div className="relative">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
            <Input
              className="h-8 pl-7 text-xs"
              placeholder={t("data.searchFields")}
              value={fieldsSearch}
              onChange={(event) => setFieldsSearch(event.target.value)}
            />
          </div>
          <div className="flex max-h-80 flex-col gap-2 overflow-y-auto">
            {allFields
              .filter((field) => {
                const query = fieldsSearch.trim().toLowerCase();
                if (!query) return true;
                return (
                  field.toLowerCase().includes(query) ||
                  (fieldMetas.get(field)?.title ?? "").toLowerCase().includes(query)
                );
              })
              .map((field) => (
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
                  {/* Same rule as the grid header: the schema title when there is
                      one, the raw key as a hint so it stays discoverable. */}
                  <span
                    className="text-xs"
                    title={
                      fieldMetas.get(field)?.description ??
                      (fieldMetas.get(field)?.title ? field : undefined)
                    }
                  >
                    {fieldMetas.get(field)?.title ?? (
                      <span className="font-mono">{field}</span>
                    )}
                  </span>
                </label>
              ))}
            {allFields.length === 0 ? (
              <p className="text-muted-foreground text-sm">{t("data.noVisibleFields")}</p>
            ) : null}
          </div>
          <DialogFooter className="flex-wrap gap-2 sm:justify-between">
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setHiddenFields(new Set())}>
                {t("data.showAll")}
              </Button>
              <Button
                variant="outline"
                onClick={() => setHiddenFields(new Set(allFields))}
                disabled={allFields.length === 0}
              >
                {t("data.hideAll")}
              </Button>
            </div>
            <div className="flex gap-2">
              <Button
                variant="ghost"
                onClick={() => updateLayout({ order: [], widths: {}, dates: {} })}
              >
                {t("data.resetColumns")}
              </Button>
              <Button onClick={() => setFieldsOpen(false)}>{t("data.done")}</Button>
            </div>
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
        agentConfirm={t("agent.confirm.deleteDocuments", { count: selected.size })}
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
        agentConfirm={t("agent.confirm.clearTable", { table: activeTable ?? "" })}
        destructive
        pending={busy}
        onConfirm={clearTable}
      />
    </>
  );

  /**
   * Official Add filter behaviour: clicking a field creates the filter immediately and opens the editor;
   * defaults depend on the field type (string `""`, boolean `false`, number `0`,
   * `_creationTime` uses the current time and defaults to `≤`). The arrow to the right of a field only means
   * the field has an index, not that there is a submenu.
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

/**
 * Sortable wrapper for one header cell.
 *
 * @dnd-kit transforms the <th> itself, so the header keeps its column width
 * while the overlay renders a drag preview; the grip is the only element with
 * drag listeners, keeping sort / filter / resize buttons clickable.
 */
function SortableColumnHeader({
  field,
  meta,
  width,
  sortField,
  order,
  isDateLike,
  isDate,
  onSort,
  onToggleDate,
  onOpen,
  onResize,
}: {
  field: string;
  meta?: { title: string; description?: string };
  width: number;
  sortField: string;
  order: "asc" | "desc";
  isDateLike: boolean;
  isDate: boolean;
  onSort: () => void;
  onToggleDate: () => void;
  onOpen: (menu: { field: string; x: number; y: number }) => void;
  onResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: field });
  return (
    <TableHead
      ref={setNodeRef}
      data-field={field}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
        zIndex: isDragging ? 10 : undefined,
      }}
    >
      <DataColumnHeader
        field={field}
        meta={meta}
        width={width}
        sortField={sortField}
        order={order}
        isDateLike={isDateLike}
        isDate={isDate}
        dragging={isDragging}
        dragHandleProps={{ attributes, listeners }}
        onSort={onSort}
        onToggleDate={onToggleDate}
        onOpen={onOpen}
        onResize={onResize}
      />
    </TableHead>
  );
}

/**
 * One header cell of the data grid.
 *
 * Mirrors the official header, which packs five controls into one cell and only
 * reveals the secondary ones on hover:
 *
 * - the label opens the column menu (sort, copy, filter, hide) and carries the
 *   schema title / description as a tooltip;
 * - a sort button appears on hover (or stays visible while the column is sorted)
 *   and toggles the direction, like the official `Sort by <field>` button;
 * - date-like numeric columns get a calendar / `#` toggle that switches between
 *   rendering the number and rendering it as a timestamp;
 * - a grip handle on hover drags the column to another position;
 * - the right edge resizes the column, and a right click opens the column menu.
 */
function DataColumnHeader({
  field,
  meta,
  width,
  sortField,
  order,
  isDateLike,
  isDate,
  dragging,
  onSort,
  onToggleDate,
  onOpen,
  onResize,
  dragHandleProps,
}: {
  field: string;
  /** Field title / description from the schema; hover the header to see them. */
  meta?: { title: string; description?: string };
  /** Current width in pixels, applied through the table's colgroup. */
  width: number;
  sortField: string;
  order: "asc" | "desc";
  /** The field's values look like timestamps, so a date toggle makes sense. */
  isDateLike: boolean;
  /** The field is currently rendered as a date. */
  isDate: boolean;
  /** This column is being dragged. */
  dragging: boolean;
  onSort: () => void;
  onToggleDate: () => void;
  onOpen: (menu: { field: string; x: number; y: number }) => void;
  onResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
  dragHandleProps: {
    attributes: ReturnType<typeof useSortable>["attributes"];
    listeners: ReturnType<typeof useSortable>["listeners"];
  };
}) {
  const { t } = useI18n();
  const active = sortField === field;
  /*
   * A schema field with `.meta({ title })` is labelled with that title instead of the
   * raw key, so the grid reads like a product screen rather than a database dump.
   * Hovering still shows the key (what queries and JSON use) plus the description.
   */
  const label = meta?.title ?? field;
  const hover = [meta?.title ? field : null, meta?.description]
    .filter(Boolean)
    .join("\n");
  const sortLabel = active
    ? t(order === "asc" ? "data.sortDescending" : "data.sortAscending")
    : t("data.sortBy", { field: label });
  return (
    <div
      className={cn(
        "group/header relative flex h-full min-w-0 items-center gap-1 pr-2",
        // The dragged column stays in place at half opacity, exactly like the
        // official header: the drop target is shown by the accent line drawn by the
        // table wrapper, not by shifting the column around.
        dragging && "cursor-grabbing",
      )}
      onContextMenu={(event) => {
        event.preventDefault();
        onOpen({ field, x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        title={hover || undefined}
        className="hover:text-foreground inline-flex min-w-0 items-center gap-1"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          onOpen({ field, x: rect.left, y: rect.bottom + 4 });
        }}
      >
        {/* A long title is truncated instead of overflowing the header cell; the
            tooltip still exposes the full key and description. */}
        <span className="min-w-0 truncate">{label}</span>
      </button>

      {/* Sort: visible on hover and while active, like the official header. */}
      <button
        type="button"
        aria-label={sortLabel}
        title={sortLabel}
        className={cn(
          "hover:bg-muted flex size-4 shrink-0 items-center justify-center rounded-full",
          active
            ? "text-foreground"
            : "text-muted-foreground opacity-0 group-hover/header:opacity-100",
        )}
        onClick={onSort}
      >
        {active ? (
          order === "asc" ? (
            <ArrowUp className="size-3" />
          ) : (
            <ArrowDown className="size-3" />
          )
        ) : (
          <ArrowUpDown className="size-3" />
        )}
      </button>

      {isDateLike ? (
        <button
          type="button"
          aria-label={isDate ? t("data.showAsNumber") : t("data.showAsDate")}
          title={t("data.toggleDateRendering")}
          className="text-muted-foreground hover:bg-muted hover:text-foreground flex size-4 shrink-0 items-center justify-center rounded-full"
          onClick={onToggleDate}
        >
          {isDate ? (
            <CalendarDays className="size-3.5" />
          ) : (
            <span aria-hidden className="font-mono text-xs leading-none">
              #
            </span>
          )}
        </button>
      ) : null}

      {/* Drag handle: only on hover, and only while the pointer is over the cell. */}
      <button
        type="button"
        {...dragHandleProps.attributes}
        {...dragHandleProps.listeners}
        aria-label={t("data.dragColumn")}
        title={t("data.dragColumn")}
        className="text-muted-foreground hover:bg-muted ml-auto flex size-5 shrink-0 cursor-grab items-center justify-center rounded-sm opacity-0 group-hover/header:opacity-100 active:cursor-grabbing"
      >
        <GripVertical className="size-3.5" />
      </button>

      {/* Resize handle on the trailing edge; `touch-none` keeps a drag from
          scrolling the grid on a touch screen. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("data.resizeColumn", { field: label })}
        title={t("data.resizeColumn", { field: label })}
        onPointerDown={onResize}
        className="absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize touch-none select-none"
      />
    </div>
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
      className={`hover:bg-muted flex items-center gap-2 rounded px-2 py-1.5 text-left disabled:cursor-not-allowed disabled:opacity-50 ${
        destructive ? "text-destructive" : ""
      }`}
    >
      {icon}
      <span className="flex-1">{label}</span>
      {shortcut ? (
        <span className="text-muted-foreground text-[10px]">{shortcut}</span>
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
          {error ? <p className="text-destructive text-sm">{error}</p> : null}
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

/**
 * Floating editor for a single primitive cell.
 *
 * The official dashboard edits a value in a small overlay anchored to the cell
 * instead of inside it: table columns are narrow, the grid scrolls in both
 * directions, and values such as long strings or JSON literals need room. The
 * overlay is `position: fixed` so no scroll container can clip it, follows the
 * anchor cell while the table scrolls, and always stays inside the viewport.
 *
 * Keyboard: Return saves, Shift+Return inserts a newline, Esc cancels. A click
 * anywhere else saves too, the way spreadsheet grids behave, so a finished edit
 * is not silently dropped.
 */
function CellEditor({
  rect,
  field,
  value,
  boolean: isBoolean,
  error,
  onChange,
  onSave,
  onCancel,
  onOpenDocument,
}: {
  /** Viewport rectangle of the anchor cell. */
  rect: CellAnchorRect;
  /** Field name, used for the accessible label. */
  field: string;
  /** Current draft text. */
  value: string;
  /** Booleans are edited with a select instead of a textarea. */
  boolean: boolean;
  /** Validation or server error, rendered below the input. */
  error: string | null;
  onChange: (next: string) => void;
  onSave: () => void;
  onCancel: () => void;
  /** Switch to the full JSON document editor for this row. */
  onOpenDocument: () => void;
}) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  /*
   * The vertical position is measured after the first paint because the height
   * depends on the value (the textarea grows with its content). Until then the
   * overlay stays invisible, so it never shows up in a wrong spot first.
   */
  const [top, setTop] = useState<number | null>(null);

  const width = Math.min(
    Math.max(rect.width, CELL_EDITOR_MIN_WIDTH),
    window.innerWidth - CELL_EDITOR_MARGIN * 2,
  );
  const left = Math.min(
    Math.max(CELL_EDITOR_MARGIN, rect.left),
    Math.max(CELL_EDITOR_MARGIN, window.innerWidth - width - CELL_EDITOR_MARGIN),
  );

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const height = element.offsetHeight;
    const centered = rect.top + rect.height / 2 - height / 2;
    setTop(
      Math.min(
        Math.max(CELL_EDITOR_MARGIN, centered),
        Math.max(CELL_EDITOR_MARGIN, window.innerHeight - height - CELL_EDITOR_MARGIN),
      ),
    );
  }, [rect.top, rect.height]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) onSave();
    };
    // Capture phase: the grid's own row / cell handlers must not consume the
    // press before the click-outside check has seen it.
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [onSave]);

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-label={t("data.editCell", { field })}
      className={cn(
        "border-ring bg-popover fixed z-50 flex flex-col gap-1 rounded-lg border p-2 text-xs",
        // Hidden during the first measuring pass, by opacity rather than
        // `visibility`: a `visibility: hidden` element cannot take focus, which
        // would break the textarea's `autoFocus`.
        top === null && "pointer-events-none opacity-0",
      )}
      style={{ left, top: top ?? rect.top, width }}
    >
      {isBoolean ? (
        <select
          autoFocus
          aria-label={t("data.editCell", { field })}
          className="border-input bg-background h-7 w-full rounded-sm border px-1 font-mono text-xs outline-none"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onSave();
            } else if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
          }}
        >
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : (
        <Textarea
          autoFocus
          rows={1}
          spellCheck={false}
          aria-label={t("data.editCell", { field })}
          aria-invalid={error ? true : undefined}
          className="thin-scrollbar min-h-7 resize-none border-0 bg-transparent px-1 py-0 font-mono text-xs focus-visible:ring-0"
          style={{ maxHeight: CELL_EDITOR_MAX_HEIGHT }}
          value={value}
          onValueChange={(next) => onChange(next)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            } else if (event.key === "Enter" && !event.shiftKey) {
              // Return saves like the official editor; Shift+Return keeps a
              // newline inside the value.
              event.preventDefault();
              onSave();
            }
          }}
        />
      )}
      {error ? <span className="text-destructive px-1 text-[10px]">{error}</span> : null}
      <div className="border-border flex items-center justify-between gap-2 border-t pt-1.5">
        <div className="text-muted-foreground flex items-center gap-3 text-[10px]">
          <span className="flex items-center gap-1">
            <kbd className="border-border bg-muted text-foreground rounded-xs border px-1 font-mono text-[9px] leading-4">
              Esc
            </kbd>
            {t("data.cellCancelHint")}
          </span>
          <span className="flex items-center gap-1">
            <kbd className="border-border bg-muted text-foreground rounded-xs border px-1 font-mono text-[9px] leading-4">
              Return
            </kbd>
            {t("data.cellSaveHint")}
          </span>
        </div>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("data.openInEditor")}
          title={t("data.openInEditor")}
          onClick={onOpenDocument}
        >
          <Maximize2 />
        </Button>
      </div>
    </div>
  );
}
