import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  useStore,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  ArrowUpRight,
  ChevronDown,
  Info,
  Fingerprint,
  Maximize2,
  Minus,
  Plus,
  RotateCcw,
  Search,
  Table2,
} from "lucide-react";
import { Link } from "@tanstack/react-router";
import { Button } from "@vultro/ui/components/button";
import { Checkbox } from "@vultro/ui/components/checkbox";
import { Input } from "@vultro/ui/components/input";
import { cn } from "@vultro/ui/lib/utils";
import { useI18n } from "@/lib/i18n";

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
const SEARCH_OVERLAY_HEIGHT = 56;
/**
 * Smallest zoom the automatic layout accepts for extra columns.
 *
 * Below ~0.75 the 12px field names stop being readable, so the layout drops a
 * column instead of shrinking the text further.
 */
const MIN_COLUMN_ZOOM = 0.75;

function overflow<T>(items: T[], max: number): { visible: T[]; hidden: number } {
  if (items.length <= max + 1) return { visible: items, hidden: 0 };
  return { visible: items.slice(0, max), hidden: items.length - max };
}

function TableNodeView({ data, selected }: NodeProps<TableNode>) {
  const { t } = useI18n();
  const fields = overflow(data.fields, 10);
  const indexes = overflow(data.indexes, 4);
  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-lg border bg-background text-foreground",
        selected && "border-primary ring-2 ring-primary/30",
      )}
      style={{ width: NODE_WIDTH }}
    >
      <div className="flex h-10 items-center gap-1.5 border-b border-border bg-muted px-2.5 font-mono text-sm font-medium">
        <Table2 className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">{data.table}</span>
      </div>
      <div className="flex flex-col py-1">
        {data.fields.length === 0 ? (
          <div className="flex h-7 items-center px-2.5 text-xs text-muted-foreground italic">
            {t("schemaGraph.noFields")}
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
              {field.optional ? <span className="text-muted-foreground">?</span> : null}
            </span>
            {field.title || field.description ? (
              <Info className="size-3 shrink-0 text-muted-foreground/70" />
            ) : null}
            <span className="ml-auto min-w-0 shrink truncate pl-2 font-mono text-[10px] text-muted-foreground">
              {field.type}
            </span>
          </div>
        ))}
        {fields.hidden > 0 ? (
          <div className="flex h-7 items-center px-2.5 text-xs text-muted-foreground">
            {t(
              fields.hidden === 1
                ? "schemaGraph.moreFields.one"
                : "schemaGraph.moreFields.other",
              { count: fields.hidden },
            )}
          </div>
        ) : null}
      </div>
      {data.indexes.length > 0 ? (
        <div className="flex flex-col border-t border-border py-1">
          <div className="flex h-7 items-center px-2.5 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
            {t("schemaGraph.indexes")}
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
                <Search className="size-3 shrink-0 text-muted-foreground" />
              ) : index.kind === "vector" ? (
                <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" />
              ) : (
                <Fingerprint className="size-3 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 shrink truncate font-mono">{index.name}</span>
              <span className="ml-auto min-w-0 shrink truncate pl-2 font-mono text-[10px] text-muted-foreground">
                {index.fields.join(", ")}
              </span>
            </div>
          ))}
          {indexes.hidden > 0 ? (
            <div className="flex h-7 items-center px-2.5 text-xs text-muted-foreground">
              {t(
                indexes.hidden === 1
                  ? "schemaGraph.moreIndexes.one"
                  : "schemaGraph.moreIndexes.other",
                { count: indexes.hidden },
              )}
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
function positionKey(componentId: string, grouped: boolean, columns: number): string {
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
    if ((width - CANVAS_PADDING * 2) / content >= MIN_COLUMN_ZOOM) return columns;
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
        y: Math.floor(index / columns) * 320,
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
  onSearchChange,
  onSelectTable,
}: {
  graph: SchemaGraphData;
  componentId: string;
  search: string;
  onSearchChange: (value: string) => void;
  onSelectTable: (table: string) => void;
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
  const { t } = useI18n();
  const edges = useMemo(() => buildEdges(graph), [graph]);
  const { fitView, setViewport, zoomIn, zoomOut } = useReactFlow();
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

  /**
   * Frames the graph by width only.
   *
   * `fitView` fits width *and* height, so on a phone (one column, many tables) it
   * shrinks everything to ~0.35 to show the whole column at once. Fitting the
   * width keeps the cards at a readable size and lets the user scroll down the
   * column, which is how a long list of tables is read anyway.
   */
  const fitGraph = useCallback(() => {
    const element = canvasRef.current;
    if (!element) return;
    const width = element.clientWidth;
    if (width <= 0) return;
    const contentWidth = columns * NODE_WIDTH + (columns - 1) * NODE_GAP;
    const zoom = Math.min(1, Math.max(0.2, (width - CANVAS_PADDING * 2) / contentWidth));
    void setViewport(
      {
        x: (width - contentWidth * zoom) / 2,
        // The floating search box sits on top of the canvas, so the first row of
        // cards starts below it instead of behind it.
        y: CANVAS_PADDING + SEARCH_OVERLAY_HEIGHT,
        zoom,
      },
      { duration: 250 },
    );
  }, [columns, setViewport]);

  const rebuild = useCallback(
    (fit: boolean) => {
      const positions = readPositions(positionsKey);
      positionsRef.current = positions;
      setNodes(buildNodes(graph, positions, search, grouped, columns));
      if (fit) {
        window.requestAnimationFrame(() => fitGraph());
      }
    },
    [columns, componentId, fitGraph, graph, grouped, positionsKey, search, setNodes],
  );

  useEffect(() => {
    rebuild(true);
    // Re-layout only when the graph / component / grouping mode changes; search only updates highlights.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, componentId, grouped, columns]);

  useEffect(() => {
    setNodes((current) =>
      buildNodes(graph, positionsRef.current, search, grouped, columns).map((next) => {
        const existing = current.find((node) => node.id === next.id);
        return existing
          ? { ...existing, data: { ...existing.data, ...next.data } }
          : next;
      }),
    );
  }, [search, graph, grouped, columns, setNodes]);

  const selected = graph.tables.find((table) => table.table === selectedId);

  return (
    <div
      ref={canvasRef}
      className="relative h-full w-full overflow-hidden rounded-lg border border-border"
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
          positionsRef.current[node.id] = { x: node.position.x, y: node.position.y };
          try {
            localStorage.setItem(positionsKey, JSON.stringify(positionsRef.current));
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
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-8 bg-background/95 pl-7"
            placeholder={t("schemaGraph.searchPlaceholder")}
            value={search}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => window.setTimeout(() => setSearchFocused(false), 150)}
            onChange={(event) => onSearchChange(event.target.value)}
          />
        </div>
        {searchFocused && search.trim() ? (
          <div className="mt-1 flex max-h-72 flex-col overflow-y-auto rounded-lg border border-border bg-popover p-1 text-xs">
            {searchResults.map((result, index) => (
              <button
                key={`${result.kind}-${result.label}-${index}`}
                type="button"
                className="flex items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-muted"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  focusTable(result.table);
                  setSearchFocused(false);
                }}
              >
                <Table2 className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate font-mono">{result.label}</span>
                <span className="ml-auto text-[10px] text-muted-foreground uppercase">
                  {result.kind}
                </span>
              </button>
            ))}
            {searchResults.length === 0 ? (
              <p className="px-2 py-2 text-muted-foreground">
                {t("schemaGraph.noResults")}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="absolute bottom-3 left-3 z-10 flex items-center gap-1 rounded-lg border border-border bg-background/95 p-1">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("schemaGraph.zoomOut")}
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
          aria-label={t("schemaGraph.zoomIn")}
          onClick={() => zoomIn()}
        >
          <Plus />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("schemaGraph.fitView")}
          onClick={fitGraph}
        >
          <Maximize2 />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("schemaGraph.resetLayout")}
          onClick={() => {
            localStorage.removeItem(positionsKey);
            rebuild(true);
          }}
        >
          <RotateCcw />
        </Button>
        <label className="ml-2 flex items-center gap-1.5 text-xs text-muted-foreground">
          <Checkbox
            checked={grouped}
            onCheckedChange={(checked: boolean) => setGrouped(checked)}
          />
          {t("schemaGraph.automaticGrouping")}
        </label>
      </div>

      {selected ? (
        <aside className="absolute top-3 right-3 z-10 flex max-h-[calc(100%-1.5rem)] w-80 flex-col gap-3 overflow-y-auto rounded-lg border border-border bg-background p-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="truncate font-mono text-sm font-semibold">{selected.table}</h3>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("schemaGraph.close")}
              onClick={() => {
                setSelectedId(null);
                onSelectTable("");
              }}
            >
              <ChevronDown />
            </Button>
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">
              {t("schemaGraph.fields")}
            </span>
            {selected.fields.map((field) => (
              <div key={field.name} className="flex flex-col gap-0.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono">
                    {field.name}
                    {field.optional ? "?" : ""}
                  </span>
                  <span className="truncate text-muted-foreground">{field.type}</span>
                </div>
                {field.title ? (
                  <p className="wrap-break-word text-[10px] leading-snug text-foreground">
                    {field.title}
                  </p>
                ) : null}
                {field.description ? (
                  <p className="wrap-break-word text-[10px] leading-snug text-muted-foreground">
                    {field.description}
                  </p>
                ) : null}
              </div>
            ))}
            {selected.fields.length === 0 ? (
              <span className="text-xs text-muted-foreground">
                {t("schemaGraph.noFields")}
              </span>
            ) : null}
          </div>
          {selected.indexes.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                {t("schemaGraph.indexes")}
              </span>
              {selected.indexes.map((index) => (
                <div key={index.name} className="flex flex-col text-xs">
                  <span className="font-mono">{index.name}</span>
                  <span className="text-muted-foreground">{index.fields.join(", ")}</span>
                </div>
              ))}
            </div>
          ) : null}
          {/*
            A router `Link`, not a plain `<a href>`: an anchor would make the browser
            load the whole SPA again (full page reload, WebSocket reconnect, lost UI
            state) instead of a client-side navigation that only swaps the route.
          */}
          <Button
            variant="outline"
            size="sm"
            nativeButton={false}
            render={
              <Link
                to="/data"
                search={{
                  table: selected.table,
                  component: componentId || undefined,
                }}
              />
            }
          >
            {t("schemaGraph.openTable")}
          </Button>
        </aside>
      ) : null}
    </div>
  );
}

export function SchemaGraph(props: {
  graph: SchemaGraphData;
  componentId: string;
  search: string;
  onSearchChange: (value: string) => void;
  onSelectTable: (table: string) => void;
}) {
  return (
    <ReactFlowProvider>
      <SchemaCanvas {...props} />
    </ReactFlowProvider>
  );
}
