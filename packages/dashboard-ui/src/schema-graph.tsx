import {
  Background,
  BackgroundVariant,
  type Edge,
  Handle,
  MarkerType,
  MiniMap,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  useStore,
} from "@xyflow/react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import "@xyflow/react/dist/style.css";
import { Button } from "@vultro/ui/components/button";
import { Checkbox } from "@vultro/ui/components/checkbox";
import { Input } from "@vultro/ui/components/input";
import { cn } from "@vultro/ui/lib/utils";
import {
  ArrowUpRight,
  ChevronDown,
  Fingerprint,
  Info,
  Maximize2,
  Minus,
  Plus,
  RotateCcw,
  Search,
  Table2,
} from "lucide-react";

/** Text used by the schema graph; both dashboards can pass localized labels. */
export interface SchemaGraphLabels {
  noFields: string;
  fields: string;
  indexes: string;
  moreFields: (count: number) => string;
  moreIndexes: (count: number) => string;
  searchPlaceholder: string;
  noResults: string;
  zoomIn: string;
  zoomOut: string;
  fitView: string;
  resetLayout: string;
  automaticGrouping: string;
  close: string;
  openTable: string;
}

const DEFAULT_LABELS: SchemaGraphLabels = {
  noFields: "No fields",
  fields: "Fields",
  indexes: "Indexes",
  moreFields: (count) =>
    String(count) + " more field" + (count === 1 ? "" : "s"),
  moreIndexes: (count) =>
    String(count) + " more index" + (count === 1 ? "" : "es"),
  searchPlaceholder: "Search tables, fields or indexes",
  noResults: "No results",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  fitView: "Fit view",
  resetLayout: "Reset layout",
  automaticGrouping: "Automatic grouping",
  close: "Close",
  openTable: "Open table",
};

const SchemaGraphLabelsContext =
  createContext<SchemaGraphLabels>(DEFAULT_LABELS);

function useSchemaGraphLabels(): SchemaGraphLabels {
  return useContext(SchemaGraphLabelsContext);
}

/**
 * Schema graph.
 *
 * Uses `@xyflow/react` (React Flow) like the official dashboard:
 * - nodes are draggable and positions persist per deployment / component / grouping mode;
 * - the canvas supports wheel zoom, drag panning, MiniMap and Fit View;
 * - `Id<"table">` fields produce directed edges;
 * - the search box highlights matching tables / fields / indexes;
 * - clicking a node opens the right-hand details panel with a link to the Data page.
 */

export interface SchemaFieldData {
  name: string;
  type: string;
  optional: boolean;
  /** Field title written via `v.string().meta({ title })`. */
  title?: string;
  /** Field description written via `v.string().meta({ description })`. */
  description?: string;
}

export interface SchemaIndexData {
  name: string;
  fields: string[];
  kind: "index" | "search" | "vector";
}

export interface SchemaTableData {
  table: string;
  fields: SchemaFieldData[];
  indexes: SchemaIndexData[];
}

export interface SchemaGraphData {
  tables: SchemaTableData[];
  edges: Array<{
    id: string;
    source: string;
    target: string;
    field: string;
  }>;
}

type TableNodeData = {
  table: string;
  fields: SchemaFieldData[];
  indexes: SchemaIndexData[];
  highlightedFields: Set<string>;
  highlightedIndexes: Set<string>;
} & Record<string, unknown>;

type TableNode = Node<TableNodeData, "table">;

const NODE_WIDTH = 390;
/** Horizontal gutter between two columns of cards, in flow pixels. */
const NODE_GAP = 90;
/** Empty margin kept around the graph, in screen pixels. */
const CANVAS_PADDING = 24;
/** Height of the floating search field, which overlaps the top of the canvas. */
/**
 * Smallest zoom the automatic layout accepts for extra columns.
 *
 * Below ~0.75 the 12px field names stop being readable, so the layout drops a
 * column instead of shrinking the text further.
 */
const MIN_COLUMN_ZOOM = 0.75;

function overflow<T>(
  items: T[],
  max: number,
): { visible: T[]; hidden: number } {
  if (items.length <= max + 1) return { visible: items, hidden: 0 };
  return { visible: items.slice(0, max), hidden: items.length - max };
}

function TableNodeView({ data, selected }: NodeProps<TableNode>) {
  const labels = useSchemaGraphLabels();
  const fields = overflow(data.fields, 10);
  const indexes = overflow(data.indexes, 4);
  return (
    <div
      className={cn(
        "bg-background text-foreground flex flex-col overflow-hidden rounded-lg border",
        selected && "border-primary ring-primary/30 ring-2",
      )}
      style={{ width: NODE_WIDTH }}
    >
      {/* React Flow 需要可测量的端点才能绘制关系线；隐藏外观但保留 1px 命中区域。 */}
      <Handle
        type="target"
        position={Position.Left}
        className="!size-1 !border-0 !bg-transparent"
      />
      <Handle
        type="source"
        position={Position.Right}
        className="!size-1 !border-0 !bg-transparent"
      />
      <div className="border-border bg-muted flex h-10 items-center gap-1.5 border-b px-2.5 font-mono text-sm font-medium">
        <Table2 className="text-muted-foreground size-3.5 shrink-0" />
        <span className="truncate">{data.table}</span>
      </div>
      <div className="flex flex-col py-1">
        {data.fields.length === 0 ? (
          <div className="text-muted-foreground flex h-7 items-center px-2.5 text-xs italic">
            {labels.noFields}
          </div>
        ) : null}
        {fields.visible.map((field) => (
          <div
            key={field.name}
            className={cn(
              "flex h-7 items-center gap-1.5 px-2.5 text-xs",
              data.highlightedFields.has(field.name) && "bg-primary/10",
            )}
            title={fieldTooltip(field)}
          >
            <span
              className={cn(
                "min-w-0 shrink truncate font-mono",
                data.highlightedFields.has(field.name) && "font-semibold",
              )}
            >
              {field.name}
              {field.optional ? (
                <span className="text-muted-foreground">?</span>
              ) : null}
            </span>
            {field.title || field.description ? (
              <Info className="text-muted-foreground/70 size-3 shrink-0" />
            ) : null}
            <span className="text-muted-foreground ml-auto min-w-0 shrink truncate pl-2 font-mono text-[10px]">
              {field.type}
            </span>
          </div>
        ))}
        {fields.hidden > 0 ? (
          <div className="text-muted-foreground flex h-7 items-center px-2.5 text-xs">
            {labels.moreFields(fields.hidden)}
          </div>
        ) : null}
      </div>
      {data.indexes.length > 0 ? (
        <div className="border-border flex flex-col border-t py-1">
          <div className="text-muted-foreground flex h-7 items-center px-2.5 text-[10px] font-medium tracking-wide uppercase">
            {labels.indexes}
          </div>
          {indexes.visible.map((index) => (
            <div
              key={`${index.kind}:${index.name}`}
              className={cn(
                "flex h-7 items-center gap-1.5 px-2.5 text-xs",
                data.highlightedIndexes.has(index.name) && "bg-primary/10",
              )}
            >
              {/* The official UI uses a different icon per index type: a fingerprint for regular
                  indexes, a magnifier for search indexes and a diagonal arrow for vector indexes. */}
              {index.kind === "search" ? (
                <Search className="text-muted-foreground size-3 shrink-0" />
              ) : index.kind === "vector" ? (
                <ArrowUpRight className="text-muted-foreground size-3 shrink-0" />
              ) : (
                <Fingerprint className="text-muted-foreground size-3 shrink-0" />
              )}
              <span className="min-w-0 shrink truncate font-mono">
                {index.name}
              </span>
              <span className="text-muted-foreground ml-auto min-w-0 shrink truncate pl-2 font-mono text-[10px]">
                {index.fields.join(", ")}
              </span>
            </div>
          ))}
          {indexes.hidden > 0 ? (
            <div className="text-muted-foreground flex h-7 items-center px-2.5 text-xs">
              {labels.moreIndexes(indexes.hidden)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Field tooltip: title required, description optional, separated by a newline. */
function fieldTooltip(field: SchemaFieldData): string | undefined {
  const parts = [field.title, field.description].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return parts.length > 0 ? parts.join("\n") : undefined;
}

const nodeTypes = { table: TableNodeView };

interface SavedPositions {
  [table: string]: { x: number; y: number };
}

/**
 * localStorage key of the hand-dragged layout.
 *
 * The key carries the column count: an arrangement dragged on a three-column
 * desktop canvas would place cards outside a one-column phone canvas, so each
 * column count keeps its own layout.
 */
function positionKey(
  componentId: string,
  grouped: boolean,
  columns: number,
): string {
  const mode = grouped ? "grouped" : "plain";
  return `vultro.schema.layout.${componentId || "app"}.${mode}.c${columns}`;
}

/**
 * How many table cards fit side by side on a canvas of `width` pixels.
 *
 * Cards are `NODE_WIDTH` wide with a `NODE_GAP` gutter between them; never more
 * than the grouping mode asks for (2 when grouped, 3 otherwise), never fewer
 * than one. `width` is 0 before the first measurement, which falls back to the
 * maximum so the first paint is not laid out one card per row.
 */
function columnsForWidth(width: number, grouped: boolean): number {
  const max = grouped ? 2 : 3;
  if (width <= 0) return max;
  for (let columns = max; columns > 1; columns -= 1) {
    const content = columns * NODE_WIDTH + (columns - 1) * NODE_GAP;
    if ((width - CANVAS_PADDING * 2) / content >= MIN_COLUMN_ZOOM)
      return columns;
  }
  return 1;
}

function readPositions(key: string): SavedPositions {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    return JSON.parse(raw) as SavedPositions;
  } catch {
    return {};
  }
}

/**
 * Lays the table cards out on a grid.
 *
 * `columns` comes from the measured canvas width (see `columnsForWidth`): the cards
 * are 390px wide, so a grid with more columns than fit can only be shown by
 * zooming out to ~0.5, which makes the field names unreadable. A phone gets one
 * column, which fits almost 1:1, and the user pans vertically instead.
 */
/** 估算卡片高度：11 个字段 + 索引区域比固定 320px 行距高得多。 */
function estimatedNodeHeight(table: SchemaGraphData["tables"][number]): number {
  const visibleFields = Math.min(table.fields.length, 10);
  const hiddenFields = table.fields.length > 10 ? 1 : 0;
  const visibleIndexes = Math.min(table.indexes.length, 4);
  const hiddenIndexes = table.indexes.length > 4 ? 1 : 0;
  const header = 40;
  const fieldRows =
    table.fields.length === 0 ? 1 : visibleFields + hiddenFields;
  const indexRows =
    table.indexes.length === 0 ? 0 : 1 + visibleIndexes + hiddenIndexes;
  return header + 8 + fieldRows * 28 + indexRows * 28 + 12;
}

/** 当前行之前所有行的最大高度 + 行间距。 */
function rowOffset(
  index: number,
  columns: number,
  tables: SchemaGraphData["tables"],
): number {
  const row = Math.floor(index / columns);
  let y = 0;
  for (let previous = 0; previous < row; previous += 1) {
    const start = previous * columns;
    const rowTables = tables.slice(start, start + columns);
    y += Math.max(...rowTables.map(estimatedNodeHeight), 0) + NODE_GAP;
  }
  return y;
}

function buildNodes(
  graph: SchemaGraphData,
  positions: SavedPositions,
  search: string,
  grouped: boolean,
  columns: number,
): TableNode[] {
  const query = search.trim().toLowerCase();
  return graph.tables.map((table, index) => {
    const highlightedFields = new Set(
      table.fields
        .filter((field) => query && field.name.toLowerCase().includes(query))
        .map((field) => field.name),
    );
    const highlightedIndexes = new Set(
      table.indexes
        .filter((idx) => query && idx.name.toLowerCase().includes(query))
        .map((idx) => idx.name),
    );
    return {
      id: table.table,
      type: "table",
      position: positions[table.table] ?? {
        x: (index % columns) * (NODE_WIDTH + NODE_GAP),
        y: rowOffset(index, columns, graph.tables),
      },
      data: {
        table: table.table,
        fields: table.fields,
        indexes: table.indexes,
        highlightedFields,
        highlightedIndexes,
      },
    };
  });
}

function buildEdges(graph: SchemaGraphData): Edge[] {
  return graph.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    label: edge.field,
    type: "smoothstep",
    animated: false,
    style: { stroke: "var(--border)", strokeWidth: 1.5 },
    labelStyle: { fill: "var(--muted-foreground)", fontSize: 10 },
    labelBgStyle: { fill: "var(--background)" },
    markerEnd: {
      type: MarkerType.ArrowClosed,
      color: "var(--muted-foreground)",
      width: 14,
      height: 14,
    },
  }));
}

function SchemaCanvas({
  graph,
  componentId,
  search,
  labels,
  onSearchChange,
  onSelectTable,
  renderOpenTable,
}: {
  graph: SchemaGraphData;
  componentId: string;
  search: string;
  labels: SchemaGraphLabels;
  onSearchChange: (value: string) => void;
  onSelectTable: (table: string) => void;
  renderOpenTable?: (table: string) => ReactNode;
}) {
  const [grouped, setGrouped] = useState(true);
  /*
   * Columns follow the canvas width, not the window width: the sidebar and page
   * padding take a large, variable share of the window, and only a layout that
   * fits the canvas can be shown by `fitView` without shrinking the text.
   */
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [canvasWidth, setCanvasWidth] = useState(0);
  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    setCanvasWidth(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCanvasWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const columns = columnsForWidth(canvasWidth, grouped);
  const positionsKey = positionKey(componentId, grouped, columns);
  const positionsRef = useRef<SavedPositions>({});
  const [nodes, setNodes, onNodesChange] = useNodesState<TableNode>([]);
  const edges = useMemo(() => buildEdges(graph), [graph]);
  const { fitView, zoomIn, zoomOut } = useReactFlow();
  const zoom = useStore((state) => state.transform[2]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);

  const searchResults = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return [];
    const results: Array<{ table: string; label: string; kind: string }> = [];
    for (const table of graph.tables) {
      if (table.table.toLowerCase().includes(query)) {
        results.push({ table: table.table, label: table.table, kind: "table" });
      }
      for (const field of table.fields) {
        if (field.name.toLowerCase().includes(query)) {
          results.push({
            table: table.table,
            label: `${table.table}.${field.name}`,
            kind: "field",
          });
        }
      }
      for (const index of table.indexes) {
        if (index.name.toLowerCase().includes(query)) {
          results.push({
            table: table.table,
            label: `${table.table} · ${index.name}`,
            kind: "index",
          });
        }
      }
    }
    return results.slice(0, 12);
  }, [graph.tables, search]);

  function focusTable(table: string) {
    setSelectedId(table);
    onSelectTable(table);
    void fitView({
      nodes: [{ id: table }],
      padding: 0.5,
      maxZoom: 1.2,
      duration: 300,
    });
  }

  /** Fit the real node bounds, including cards dragged far from the origin. */
  const fitGraph = useCallback(() => {
    void fitView({ padding: 0.2, duration: 250, maxZoom: 1 });
  }, [fitView]);

  const rebuild = useCallback(
    (fit: boolean) => {
      const positions = readPositions(positionsKey);
      positionsRef.current = positions;
      setNodes(buildNodes(graph, positions, search, grouped, columns));
      if (fit) {
        window.requestAnimationFrame(() => fitGraph());
      }
    },
    [
      columns,
      componentId,
      fitGraph,
      graph,
      grouped,
      positionsKey,
      search,
      setNodes,
    ],
  );

  useEffect(() => {
    rebuild(true);
    // Re-layout only when the graph / component / grouping mode changes; search only updates highlights.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, componentId, grouped, columns]);

  useEffect(() => {
    setNodes((current) =>
      buildNodes(graph, positionsRef.current, search, grouped, columns).map(
        (next) => {
          const existing = current.find((node) => node.id === next.id);
          return existing
            ? { ...existing, data: { ...existing.data, ...next.data } }
            : next;
        },
      ),
    );
  }, [search, graph, grouped, columns, setNodes]);

  const selected = graph.tables.find((table) => table.table === selectedId);

  return (
    <div
      ref={canvasRef}
      className="border-border relative h-full w-full overflow-hidden rounded-lg border"
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onNodeClick={(_event, node) => {
          setSelectedId(node.id);
          onSelectTable(node.id);
        }}
        onNodeDragStop={(_event, node) => {
          positionsRef.current[node.id] = {
            x: node.position.x,
            y: node.position.y,
          };
          try {
            localStorage.setItem(
              positionsKey,
              JSON.stringify(positionsRef.current),
            );
          } catch {
            // localStorage is unwritable in private mode; dragging still applies to the current session.
          }
        }}
        onPaneClick={() => {
          setSelectedId(null);
          onSelectTable("");
        }}
        // No declarative `fitView` (it fits width and height); the width-only framing
        // lives in `fitGraph`, which also runs as soon as the flow reports ready —
        // `setViewport` is a no-op before that.
        onInit={() => fitGraph()}
        minZoom={0.05}
        maxZoom={2.5}
        nodesConnectable={false}
        elementsSelectable
        panOnScroll
        selectionOnDrag
        proOptions={{ hideAttribution: true }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1}
          color="var(--border)"
        />
        <MiniMap
          pannable
          zoomable
          className="!bg-background/90"
          nodeColor="var(--muted)"
          maskColor="color-mix(in oklch, var(--background) 75%, transparent)"
        />
      </ReactFlow>

      <div className="absolute top-3 left-3 z-10 w-72">
        <div className="relative">
          <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
          <Input
            aria-label={labels.searchPlaceholder}
            className="bg-background/95 h-8 pl-7"
            placeholder={labels.searchPlaceholder}
            value={search}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => window.setTimeout(() => setSearchFocused(false), 150)}
            onChange={(event) => onSearchChange(event.target.value)}
          />
        </div>
        {searchFocused && search.trim() ? (
          <div className="border-border bg-popover mt-1 flex max-h-72 flex-col overflow-y-auto rounded-lg border p-1 text-xs">
            {searchResults.map((result, index) => (
              <button
                key={`${result.kind}-${result.label}-${index}`}
                type="button"
                className="hover:bg-muted flex items-center gap-2 rounded px-2 py-1.5 text-left"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  focusTable(result.table);
                  setSearchFocused(false);
                }}
              >
                <Table2 className="text-muted-foreground size-3.5 shrink-0" />
                <span className="truncate font-mono">{result.label}</span>
                <span className="text-muted-foreground ml-auto text-[10px] uppercase">
                  {result.kind}
                </span>
              </button>
            ))}
            {searchResults.length === 0 ? (
              <p className="text-muted-foreground px-2 py-2">
                {labels.noResults}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="border-border bg-background/95 absolute bottom-3 left-3 z-10 flex items-center gap-1 rounded-lg border p-1">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={labels.zoomOut}
          onClick={() => zoomOut()}
        >
          <Minus />
        </Button>
        <span className="w-12 text-center text-xs tabular-nums">
          {Math.round(zoom * 100)}%
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={labels.zoomIn}
          onClick={() => zoomIn()}
        >
          <Plus />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={labels.fitView}
          onClick={fitGraph}
        >
          <Maximize2 />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={labels.resetLayout}
          onClick={() => {
            localStorage.removeItem(positionsKey);
            rebuild(true);
          }}
        >
          <RotateCcw />
        </Button>
        <label className="text-muted-foreground ml-2 flex items-center gap-1.5 text-xs">
          <Checkbox
            checked={grouped}
            onCheckedChange={(checked: boolean) => setGrouped(checked)}
          />
          {labels.automaticGrouping}
        </label>
      </div>

      {selected ? (
        <aside className="border-border bg-background absolute top-3 right-3 z-10 flex max-h-[calc(100%-1.5rem)] w-80 flex-col gap-3 overflow-y-auto rounded-lg border p-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="truncate font-mono text-sm font-semibold">
              {selected.table}
            </h3>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={labels.close}
              onClick={() => {
                setSelectedId(null);
                onSelectTable("");
              }}
            >
              <ChevronDown />
            </Button>
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs font-medium">
              {labels.fields}
            </span>
            {selected.fields.map((field) => (
              <div key={field.name} className="flex flex-col gap-0.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono">
                    {field.name}
                    {field.optional ? "?" : ""}
                  </span>
                  <span className="text-muted-foreground truncate">
                    {field.type}
                  </span>
                </div>
                {field.title ? (
                  <p className="text-foreground text-[10px] leading-snug wrap-break-word">
                    {field.title}
                  </p>
                ) : null}
                {field.description ? (
                  <p className="text-muted-foreground text-[10px] leading-snug wrap-break-word">
                    {field.description}
                  </p>
                ) : null}
              </div>
            ))}
            {selected.fields.length === 0 ? (
              <span className="text-muted-foreground text-xs">
                {labels.noFields}
              </span>
            ) : null}
          </div>
          {selected.indexes.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-muted-foreground text-xs font-medium">
                {labels.indexes}
              </span>
              {selected.indexes.map((index) => (
                <div key={index.name} className="flex flex-col text-xs">
                  <span className="font-mono">{index.name}</span>
                  <span className="text-muted-foreground">
                    {index.fields.join(", ")}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          {/*
            A router `Link`, not a plain `<a href>`: an anchor would make the browser
            load the whole SPA again (full page reload, WebSocket reconnect, lost UI
            state) instead of a client-side navigation that only swaps the route.
          */}
          {renderOpenTable ? renderOpenTable(selected.table) : null}
        </aside>
      ) : null}
    </div>
  );
}

export function SchemaGraph(props: {
  graph: SchemaGraphData;
  componentId: string;
  search: string;
  labels?: Partial<SchemaGraphLabels>;
  onSearchChange: (value: string) => void;
  onSelectTable: (table: string) => void;
  renderOpenTable?: (table: string) => ReactNode;
}) {
  const labels = { ...DEFAULT_LABELS, ...props.labels };
  return (
    <SchemaGraphLabelsContext.Provider value={labels}>
      <ReactFlowProvider>
        <SchemaCanvas {...props} labels={labels} />
      </ReactFlowProvider>
    </SchemaGraphLabelsContext.Provider>
  );
}
