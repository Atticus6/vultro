import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useConvexConnectionState, useMutation, useQuery } from "convex/react";
import { Button } from "@vultro/ui/components/button";
import { Input } from "@vultro/ui/components/input";
import { cn } from "@vultro/ui/lib/utils";
import { api } from "../convex/_generated/api";
import type { Doc } from "../convex/_generated/dataModel";
import FilesPage from "./FilesPage";

/**
 * Todo document type.
 *
 * Derived from `convex/schema.ts` so it shares the same DataModel as `ctx.db`
 * and `api.todos.*`; do not hand-write a loose shape with a string `_id`.
 */
type Todo = Doc<"todos">;

type Filter = "all" | "active" | "completed";

/** Toolbar filters; the order is stable so the array is not rebuilt on every render. */
const FILTERS = [
  ["all", "All"],
  ["active", "Active"],
  ["completed", "Completed"],
] as const;

/** Page tabs. Both views share one Convex client, so switching never reconnects. */
const TABS = [
  ["todos", "Todos"],
  ["files", "Files"],
] as const;

function tempId(): Todo["_id"] {
  const value =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `optimistic-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  // The temporary ID only lives in optimistic local state; the server Transition
  // replaces it with a real Id.
  return value as Todo["_id"];
}

/**
 * Optimistic inserts use a temporary UUID that is not a valid server-side
 * document id, so toggle/delete must be blocked until the server Transition
 * replaces it with the real id.
 */
function isOptimistic(todo: Todo): boolean {
  return todo._id.includes("-");
}

function messageOf(error: unknown): string {
  if (error && typeof error === "object") {
    const data = (error as { data?: { message?: string } }).data;
    if (data?.message) return data.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Count with the correct singular / plural noun ("1 item" / "3 items"). */
function itemCount(count: number): string {
  return `${count} ${count === 1 ? "item" : "items"}`;
}

/**
 * One label / value row inside the runtime panel.
 *
 * Rendered as a definition-list row: the label sits in the muted grey and the
 * value uses the mono stack, the way the console prints runtime facts.
 */
function RuntimeRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="shrink-0 text-[11px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right font-mono text-[11px] text-foreground">
        {children}
      </dd>
    </div>
  );
}

/**
 * Status dot plus label.
 *
 * The console never uses ASCII markers or coloured chips for connection state;
 * a 6px dot and one muted word carry the same information.
 */
function Status({ live, label }: { live: boolean; label: string }) {
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      <span
        aria-hidden
        className={cn(
          "h-1.5 w-1.5 shrink-0 rounded-full",
          live ? "bg-success" : "bg-warning",
        )}
      />
      <span>{label}</span>
    </span>
  );
}

/** Page navigator, shared by the desktop rail and the mobile tab row. */
function NavItems({
  tab,
  onChange,
  className,
}: {
  tab: "todos" | "files";
  onChange: (value: "todos" | "files") => void;
  className?: string;
}) {
  return (
    <div className={cn("flex gap-1", className)} role="tablist" aria-label="Switch pages">
      {TABS.map(([value, label]) => (
        <button
          key={value}
          type="button"
          role="tab"
          aria-selected={tab === value}
          onClick={() => onChange(value)}
          className={cn(
            "flex-1 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors sm:flex-none",
            tab === value
              ? "bg-secondary font-medium text-foreground"
              : "text-muted-foreground hover:bg-secondary/70 hover:text-foreground",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export default function App() {
  const todos = useQuery(api.todos.list);
  const addMutation = useMutation(api.todos.add);
  const toggleMutation = useMutation(api.todos.toggle);
  const removeMutation = useMutation(api.todos.remove);
  const clearMutation = useMutation(api.todos.clearCompleted);
  const connection = useConvexConnectionState();

  /** Current page tab: todos / files. */
  const [tab, setTab] = useState<"todos" | "files">("todos");
  const [text, setText] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  /**
   * Hydration marker used by e2e tests.
   *
   * The effect only runs after the client commit, by which point the form's
   * onChange and other event listeners are attached; SSR output never contains
   * this attribute. E2E uses it to decide when it is safe to type, which is
   * more reliable than the framework-internal `$_TSR.hydrated` flag (that is a
   * TanStack implementation detail and may flip before React commits listeners).
   */
  useEffect(() => {
    document.documentElement.dataset.vultroHydrated = "true";
  }, []);

  /**
   * Optimistic updates: mutate the local query result immediately on click and
   * let the server Transition overwrite it with real data. The Convex client's
   * `withOptimisticUpdate` is fully compatible with our MutationResponse /
   * Transition ordering.
   */
  const addTodo = useMemo(
    () =>
      addMutation.withOptimisticUpdate((localStore, args) => {
        const current = localStore.getQuery(api.todos.list, {});
        if (current === undefined) return;
        const now = Date.now();
        const todo: Todo = {
          _id: tempId(),
          _creationTime: now,
          text: args.text.trim(),
          completed: false,
          createdAt: now,
        };
        localStore.setQuery(api.todos.list, {}, [todo, ...current]);
      }),
    [addMutation],
  );

  const toggleTodo = useMemo(
    () =>
      toggleMutation.withOptimisticUpdate((localStore, args) => {
        const current = localStore.getQuery(api.todos.list, {});
        if (current === undefined) return;
        localStore.setQuery(
          api.todos.list,
          {},
          current.map((todo) =>
            todo._id === args.id ? { ...todo, completed: !todo.completed } : todo,
          ),
        );
      }),
    [toggleMutation],
  );

  const removeTodo = useMemo(
    () =>
      removeMutation.withOptimisticUpdate((localStore, args) => {
        const current = localStore.getQuery(api.todos.list, {});
        if (current === undefined) return;
        localStore.setQuery(
          api.todos.list,
          {},
          current.filter((todo) => todo._id !== args.id),
        );
      }),
    [removeMutation],
  );

  const clearCompleted = useMemo(
    () =>
      clearMutation.withOptimisticUpdate((localStore) => {
        const current = localStore.getQuery(api.todos.list, {});
        if (current === undefined) return;
        localStore.setQuery(
          api.todos.list,
          {},
          current.filter((todo) => !todo.completed),
        );
      }),
    [clearMutation],
  );

  const all = todos ?? [];
  const remaining = all.filter((todo) => !todo.completed).length;
  const completed = all.length - remaining;
  const live = connection.isWebSocketConnected;
  const visible = all.filter((todo) => {
    if (filter === "active") return !todo.completed;
    if (filter === "completed") return todo.completed;
    return true;
  });

  async function handleAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = text.trim();
    if (value.length === 0 || submitting) return;
    setSubmitting(true);
    setError(null);
    setText("");
    try {
      await addTodo({ text: value });
    } catch (caught) {
      setText(value);
      setError(messageOf(caught));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggle(todo: Todo) {
    if (isOptimistic(todo)) return;
    setError(null);
    try {
      await toggleTodo({ id: todo._id });
    } catch (caught) {
      setError(messageOf(caught));
    }
  }

  async function handleRemove(todo: Todo) {
    if (isOptimistic(todo)) return;
    setError(null);
    try {
      await removeTodo({ id: todo._id });
    } catch (caught) {
      setError(messageOf(caught));
    }
  }

  async function handleClearCompleted() {
    if (completed === 0) return;
    setError(null);
    try {
      await clearCompleted({});
    } catch (caught) {
      setError(messageOf(caught));
    }
  }

  return (
    /*
      Console-style frame: a #fafafa desktop canvas with one white 12px-radius
      surface floating on it, exactly like the OpenCode console window. The rail
      on the left mirrors the console's project / navigation column; the content
      column is what changes between Todos and Files.
    */
    <div className="min-h-screen bg-background px-3 py-3 sm:px-4 sm:py-4">
      {/*
        The card caps at 1120px on laptops (the comfortable reading width for the
        list) but fills the window from 1280px up: on a wide monitor a fixed-width
        card leaves two large empty bands, which reads as a broken layout.
      */}
      <div className="mx-auto flex min-h-[calc(100dvh-1.5rem)] w-full max-w-[1120px] flex-col overflow-hidden rounded-xl border border-border bg-card xl:max-w-none">
        <nav className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border px-3">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-ink text-[11px] font-medium text-primary-foreground"
            >
              V
            </span>
            <span className="truncate text-[13px] font-medium">Vultro</span>
            <span aria-hidden className="hidden text-ash sm:inline">
              /
            </span>
            <span className="hidden truncate text-[13px] text-muted-foreground sm:inline">
              todo demo
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground sm:gap-3">
            <Status live={live} label={live ? "Live" : "Connecting"} />
            <span className="hidden truncate text-[12px] text-stone md:inline">
              convex api · durable objects
            </span>
          </div>
        </nav>

        <div className="grid flex-1 md:grid-cols-[212px_minmax(0,1fr)]">
          {/*
            Desktop rail: project scope, page navigation and the runtime
            readout. The mobile layout folds navigation into the content column
            so the two never duplicate the same controls on one screen.
          */}
          <aside className="hidden flex-col gap-5 border-r border-border p-3 md:flex">
            <div>
              <p className="px-2 pb-1.5 text-[12px] font-medium text-muted-foreground">
                Project
              </p>
              <div className="flex items-center gap-2 rounded-md px-2 py-1.5">
                <span
                  aria-hidden
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] bg-ink text-[9px] font-medium text-primary-foreground"
                >
                  V
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                  vultro
                </span>
                <span className="text-[11px] text-ash">todo</span>
              </div>
            </div>

            <NavItems tab={tab} onChange={setTab} className="flex-col" />

            <div className="mt-auto rounded-lg border border-border bg-background p-3">
              <div className="flex items-center justify-between pb-2">
                <p className="text-[12px] font-medium text-muted-foreground">Runtime</p>
                <Status live={live} label={live ? "live" : "…"} />
              </div>
              <div className="mb-2 truncate rounded-md bg-secondary px-2 py-1 font-mono text-[11px] text-mute">
                $ vultro dev --local
              </div>
              <dl className="space-y-1 text-[12px]">
                <RuntimeRow label="runtime">durable objects</RuntimeRow>
                <RuntimeRow label="store">do sqlite</RuntimeRow>
                <RuntimeRow label="sync">{live ? "websocket" : "connecting"}</RuntimeRow>
                <RuntimeRow label="items">{all.length}</RuntimeRow>
              </dl>
            </div>
          </aside>

          <main className="min-w-0 p-4 sm:p-6">
            <NavItems tab={tab} onChange={setTab} className="mb-4 md:hidden" />

            <header>
              <h1 className="text-[20px] leading-7 font-[530] tracking-[-0.01em]">
                {tab === "todos" ? "Todo list" : "Files"}
              </h1>
              <p className="mt-1 max-w-[64ch] text-[13px] text-muted-foreground">
                {tab === "todos"
                  ? "React + convex/react live subscriptions. Every insert, update and delete commits inside a Durable Object transaction and streams back over WebSocket."
                  : "Document storage — upload, replace and rename files."}
              </p>
            </header>

            {tab === "files" && <FilesPage />}

            {tab === "todos" && (
              <>
                <form className="mt-4 flex items-center gap-2" onSubmit={handleAdd}>
                  <Input
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    placeholder="Write down what you need to do today"
                    maxLength={500}
                    aria-label="New todo"
                    className="h-8 flex-1 bg-card text-[13px] shadow-none"
                  />
                  <Button
                    type="submit"
                    className="h-8 shrink-0 px-3"
                    disabled={submitting || text.trim().length === 0}
                  >
                    {submitting ? "Adding…" : "Add"}
                  </Button>
                </form>

                {error && (
                  <p className="mt-2 rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2 text-[12px] text-destructive">
                    {error}
                  </p>
                )}

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                  <div
                    className="inline-flex items-center rounded-md bg-secondary p-0.5"
                    role="group"
                    aria-label="Filter todos"
                  >
                    {FILTERS.map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={filter === value}
                        onClick={() => setFilter(value)}
                        className={cn(
                          "rounded-[5px] px-2.5 py-1 text-[12px] transition-colors",
                          filter === value
                            ? "bg-card font-medium text-foreground shadow-[0_0_0_0.5px_rgba(0,0,0,0.12)]"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <span className="text-[12px] text-muted-foreground tabular-nums">
                    {remaining} remaining · {itemCount(all.length)}
                  </span>
                </div>

                {/*
                  One white list card: header row, rows, footer. The console
                  never floats every element in its own bordered box, so the
                  whole list shares one surface and one hairline divider set.
                */}
                <section className="mt-3 overflow-hidden rounded-lg border border-border">
                  <div className="hidden items-center gap-3 border-b border-border bg-background px-3 py-2 text-[11px] font-medium text-muted-foreground sm:flex">
                    <span className="w-4 shrink-0" />
                    <span className="flex-1">Task</span>
                    <span className="tabular-nums">{completed} done</span>
                  </div>

                  {todos === undefined ? (
                    <div aria-label="Loading">
                      {[0, 1, 2].map((index) => (
                        <div
                          key={index}
                          className="flex items-center gap-3 border-b border-border px-3 py-2.5 last:border-b-0"
                        >
                          <div className="h-4 w-4 shrink-0 animate-pulse rounded-[4px] bg-muted" />
                          <div className="h-3 w-40 animate-pulse rounded-full bg-muted" />
                        </div>
                      ))}
                    </div>
                  ) : visible.length === 0 ? (
                    <div className="px-3 py-10 text-center">
                      <p className="text-[13px] text-muted-foreground">
                        {filter === "all"
                          ? "No todos yet — write your first one above."
                          : filter === "active"
                            ? "No active todos."
                            : "No completed todos yet."}
                      </p>
                      <p className="mx-auto mt-1 max-w-[48ch] text-[12px] text-stone">
                        {filter === "all"
                          ? "Everything added here is stored in a Durable Object and synced to every open tab."
                          : filter === "active"
                            ? "Switch to Completed to see what is already done."
                            : "Check an item off and it moves here."}
                      </p>
                    </div>
                  ) : (
                    <ul>
                      {visible.map((todo) => (
                        <li
                          key={todo._id}
                          className="group flex items-center gap-3 border-b border-border px-3 py-2.5 transition-colors last:border-b-0 hover:bg-background"
                        >
                          {/*
                            A real role="checkbox" button keeps keyboard and
                            screen-reader semantics; the visual is the console's
                            16px rounded square that fills with ink when done.
                          */}
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={todo.completed}
                            aria-label={
                              todo.completed
                                ? "Mark as not completed"
                                : "Mark as completed"
                            }
                            disabled={isOptimistic(todo)}
                            onClick={() => handleToggle(todo)}
                            className={cn(
                              "mt-px flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors disabled:opacity-40",
                              todo.completed
                                ? "border-transparent bg-ink text-primary-foreground"
                                : "border-input bg-card hover:border-ash",
                            )}
                          >
                            {todo.completed && (
                              <svg
                                aria-hidden
                                viewBox="0 0 12 12"
                                className="h-2.5 w-2.5"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="M2.5 6.2 4.8 8.5 9.5 3.5" />
                              </svg>
                            )}
                          </button>
                          <span
                            className={cn(
                              "min-w-0 flex-1 break-words text-[13px]",
                              todo.completed && "text-muted-foreground line-through",
                            )}
                          >
                            {todo.text}
                          </span>
                          <button
                            type="button"
                            aria-label="Delete todo"
                            disabled={isOptimistic(todo)}
                            onClick={() => handleRemove(todo)}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-stone opacity-0 transition-colors group-hover:opacity-100 hover:bg-secondary hover:text-foreground focus-visible:opacity-100 disabled:opacity-40"
                          >
                            <svg
                              aria-hidden
                              viewBox="0 0 12 12"
                              className="h-3 w-3"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.5"
                              strokeLinecap="round"
                            >
                              <path d="M3 3l6 6M9 3l-6 6" />
                            </svg>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}

                  <div className="flex items-center justify-between gap-2 border-t border-border bg-background px-3 py-1.5 text-[12px] text-muted-foreground">
                    <span>
                      {completed === 0
                        ? "No completed items"
                        : `${completed} of ${all.length} completed`}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="-mr-1 text-muted-foreground"
                      disabled={completed === 0}
                      onClick={handleClearCompleted}
                    >
                      Clear completed
                    </Button>
                  </div>
                </section>
              </>
            )}
          </main>
        </div>

        {/* Footer: one hairline rule, caption type, status on the left. */}
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
          <Status
            live={live}
            label={live ? "Realtime sync over WebSocket" : "Connecting"}
          />
          <span className="text-stone">
            schema · query · mutation · storage · @vultro/core
          </span>
        </footer>
      </div>
    </div>
  );
}
