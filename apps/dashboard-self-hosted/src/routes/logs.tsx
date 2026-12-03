import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Eraser, FilePlus2, FileX2, Pause, PencilLine, Play, Search } from "lucide-react";
import { Badge } from "@vultro/ui/components/badge";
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
import { PageBody, PageHeader } from "@/components/app-shell";
import { JsonBlock, PageSkeleton, Pagination } from "@/components/ui-kit";
import { useSystemQuery } from "@/lib/deployment";
import { formatRelativeTime, formatTimestamp, shortId } from "@/lib/format";
import type { DeploymentEvent, PaginatedDeploymentEvents } from "@/lib/system-types";

/**
 * Logs 页。
 *
 * 对齐官方 Convex dashboard 的 LogsView：展示 deployment 的文档事件
 * （add / update / delete），支持组件、类型、关键词过滤、暂停、清空和
 * 事件详情。函数执行日志在 Functions → Logs 标签页里查看。
 */
export const Route = createFileRoute("/logs")({
  component: LogsPage,
});

type ActionFilter = "" | "add_documents" | "update_documents" | "delete_documents";

const PAGE_SIZE = 100;

interface ComponentInfo {
  path: string;
}

function eventVerb(action: string): string {
  if (action === "add_documents") return "added";
  if (action === "delete_documents") return "deleted";
  return "updated";
}

function eventSentence(event: DeploymentEvent): string {
  const table = event.metadata.table ?? "a table";
  const component = event.metadata.component
    ? ` in component ${event.metadata.component}`
    : "";
  const object =
    event.action === "delete_documents" ? "a document from" : "a document to";
  return `An admin ${eventVerb(event.action)} ${object} ${table}${component}`;
}

function eventIcon(action: string) {
  if (action === "add_documents") return FilePlus2;
  if (action === "delete_documents") return FileX2;
  return PencilLine;
}

function actionLabel(action: string): string {
  if (action === "add_documents") return "Add document";
  if (action === "delete_documents") return "Delete document";
  return "Update document";
}

function LogsPage() {
  const [page, setPage] = useState(0);
  const [componentFilter, setComponentFilter] = useState("");
  const [actionFilter, setActionFilter] = useState<ActionFilter>("");
  const [search, setSearch] = useState("");
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState<PaginatedDeploymentEvents | undefined>();
  const [clearedAt, setClearedAt] = useState(0);
  const [selectedEvent, setSelectedEvent] = useState<DeploymentEvent | null>(null);

  const components = useSystemQuery<ComponentInfo[]>("_system/frontend/components:list");

  const events = useSystemQuery<PaginatedDeploymentEvents>(
    "_system/frontend/paginatedDeploymentEvents:default",
    {
      paginationOpts: { numItems: PAGE_SIZE, cursor: String(page * PAGE_SIZE) },
    },
  );

  const source = paused ? (frozen ?? events) : events;

  const rows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return (source?.page ?? []).filter((event) => {
      if (event._creationTime <= clearedAt) return false;
      if (componentFilter && (event.metadata.component ?? "") !== componentFilter) {
        return false;
      }
      if (actionFilter && event.action !== actionFilter) return false;
      if (!query) return true;
      return [
        event.action,
        event.metadata.table ?? "",
        event.metadata.component ?? "",
        ...(event.metadata.document_ids ?? []),
      ]
        .join(" ")
        .toLowerCase()
        .includes(query);
    });
  }, [source?.page, componentFilter, actionFilter, search, clearedAt]);

  if (!source) return <PageSkeleton />;

  return (
    <>
      <PageHeader
        icon={Eraser}
        title="Logs"
        description="Deployment 文档事件流（add / update / delete）"
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                if (!paused) setFrozen(events);
                setPaused((value) => !value);
              }}
            >
              {paused ? <Play /> : <Pause />}
              {paused ? "Resume" : "Pause"}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setClearedAt(Date.now());
                setSelectedEvent(null);
              }}
            >
              <Eraser />
              Clear Logs
            </Button>
          </>
        }
      />
      <PageBody>
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Components"
            className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            value={componentFilter}
            onChange={(event) => setComponentFilter(event.target.value)}
          >
            <option value="">All components</option>
            {(components ?? []).map((component) => (
              <option key={component.path} value={component.path}>
                {component.path}
              </option>
            ))}
          </select>
          <select
            aria-label="Log types"
            className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            value={actionFilter}
            onChange={(event) => setActionFilter(event.target.value as ActionFilter)}
          >
            <option value="">All log types</option>
            <option value="add_documents">Add document</option>
            <option value="update_documents">Update document</option>
            <option value="delete_documents">Delete document</option>
          </select>
          <div className="relative w-full sm:w-72">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-8 pl-7"
              placeholder="Filter logs..."
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          {paused ? <Badge variant="outline">已暂停</Badge> : null}
        </div>

        {rows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border p-10 text-center text-sm text-muted-foreground">
            No logs match the current filters.
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border">
            {rows.map((event) => {
              const Icon = eventIcon(event.action);
              return (
                <button
                  key={event._id}
                  type="button"
                  className="flex items-start gap-3 px-4 py-3 text-left hover:bg-muted/50"
                  onClick={() => setSelectedEvent(event)}
                >
                  <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate text-sm">{eventSentence(event)}</span>
                    <span className="text-xs text-muted-foreground">
                      An admin · a document · {formatRelativeTime(event._creationTime)}
                    </span>
                  </span>
                  <Badge variant="outline" className="ml-auto shrink-0">
                    {actionLabel(event.action)}
                  </Badge>
                </button>
              );
            })}
          </div>
        )}

        <Pagination
          page={page}
          hasPrevious={page > 0}
          hasNext={!source.isDone && (source.page?.length ?? 0) > 0}
          onPrevious={() => setPage((value) => Math.max(0, value - 1))}
          onNext={() => setPage((value) => value + 1)}
        />
      </PageBody>

      <Dialog
        open={selectedEvent !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedEvent(null);
        }}
      >
        <DialogContent className="w-[min(42rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>Log detail</DialogTitle>
            <DialogDescription>
              {selectedEvent ? eventSentence(selectedEvent) : ""}
            </DialogDescription>
          </DialogHeader>
          {selectedEvent ? (
            <div className="flex flex-col gap-3 text-sm">
              <div className="grid gap-2 sm:grid-cols-2">
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Time</span>
                  <span>{formatTimestamp(selectedEvent._creationTime)}</span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Table</span>
                  <span className="font-mono text-xs">
                    {selectedEvent.metadata.table ?? "—"}
                  </span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Component</span>
                  <span className="font-mono text-xs">
                    {selectedEvent.metadata.component ?? "app"}
                  </span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Action</span>
                  <span className="font-mono text-xs">{selectedEvent.action}</span>
                </span>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">Document IDs</span>
                <JsonBlock
                  value={(selectedEvent.metadata.document_ids ?? []).map((id) =>
                    shortId(id),
                  )}
                  maxHeight="10rem"
                />
              </div>
              <JsonBlock value={selectedEvent} maxHeight="16rem" />
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setSelectedEvent(null)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
