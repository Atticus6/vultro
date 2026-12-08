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
 * One label / value row inside the dark runtime card.
 *
 * Rendered as a definition-list row so the terminal-style panel stays a real
 * table of facts instead of free-floating body copy.
 */
function RuntimeRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-3">
      <dt className="w-14 shrink-0 text-ash">{label}</dt>
      <dd className="min-w-0 truncate">{children}</dd>
    </div>
  );
}

/**
 * Main Todo List screen.
 *
 * `useQuery(api.todos.list)` subscribes to the `todos` table over WebSocket;
 * writes go through `useMutation` with optimistic updates and are reconciled
 * once the server Transition arrives.
 */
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
    <div className="flex min-h-screen flex-col">
      {/*
        Top navigation: DESIGN.md's primary-nav is a 56px-tall text bar with a
        single hairline rule underneath — no frosted glass, no shadow, no logo
        tile. The connection state is text, never a coloured dot.
      */}
      <nav className="w-full border-b border-border">
        <div className="mx-auto flex h-14 w-full max-w-[960px] items-center justify-between gap-3 px-5 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <span aria-hidden className="text-sm font-bold">
              [v]
            </span>
            <span className="text-sm font-bold tracking-[0.2em]">VULTRO</span>
            <span aria-hidden className="hidden text-border sm:inline">
              /
            </span>
            <span className="hidden text-xs text-muted-foreground sm:inline">
              todo demo
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <span
              aria-hidden
              className={cn("font-medium", live ? "text-success" : "text-warning")}
            >
              {live ? "[ok]" : "[..]"}
            </span>
            <span className="hidden sm:inline">{live ? "live" : "connecting"}</span>
            <span aria-hidden className="hidden text-border md:inline">
              ·
            </span>
            <span className="hidden md:inline">convex api · durable objects</span>
          </div>
        </div>
      </nav>

      <main className="mx-auto w-full max-w-[960px] flex-1 px-5 pt-12 sm:px-6">
        {/*
          Masthead: the display headline on the left, the single dark surface
          (DESIGN.md's hero TUI mockup) on the right. Keeping the dark block in
          its own column instead of a full-bleed banner puts the app itself
          above the fold and turns it into a runtime readout instead of a
          decorative banner.
        */}
        <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start lg:gap-10">
          <header className="space-y-4">
            <p className="text-xs tracking-[0.12em] text-muted-foreground uppercase">
              <span className="text-foreground">[1]</span> transactional todo demo
            </p>
            {/* DESIGN.md shrinks the display headline from 38px to ~28px on
                mobile; the hard line break is dropped there so the text wraps
                to the column instead of overflowing it. */}
            <h1 className="text-[1.75rem] leading-[1.5] font-bold sm:text-[2.375rem]">
              Write down what <br className="hidden sm:inline" />
              you need to do today.
            </h1>
            <p className="max-w-[52ch] text-sm text-muted-foreground">
              React +{" "}
              <code className="rounded-sm bg-surface-card px-1.5 py-0.5">
                convex/react
              </code>{" "}
              live subscriptions. Every insert, update and delete commits inside a Durable
              Object transaction and streams back over WebSocket.
            </p>
          </header>

          <aside className="bg-surface-dark p-4 text-sm text-canvas">
            <div className="flex items-center justify-between text-xs text-ash">
              <span>~/vultro · local</span>
              <span className={live ? "text-success" : "text-warning"}>
                {live ? "[ok]" : "[..]"}
              </span>
            </div>
            <div className="mt-3 flex items-center gap-2 rounded-sm bg-surface-dark-elevated px-2.5 py-1.5 text-xs">
              <span className="text-ash">$</span>
              <span>vultro dev --local</span>
            </div>
            <dl className="mt-4 space-y-1 text-xs">
              <RuntimeRow label="runtime">durable objects</RuntimeRow>
              <RuntimeRow label="store">do sqlite</RuntimeRow>
              <RuntimeRow label="sync">
                {live ? "websocket · connected" : "websocket · connecting"}
              </RuntimeRow>
              <RuntimeRow label="items">{all.length}</RuntimeRow>
            </dl>
          </aside>
        </div>

        {/*
          Page switching uses two buttons instead of a router: this play is a
          single-page demo and adding a react-router dependency buys nothing.
          Both views share one WebSocket connection, so switching tabs does not
          rebuild the Convex client.
        */}
        <div
          className="mt-12 flex items-end gap-6 border-b border-border"
          role="tablist"
          aria-label="Switch pages"
        >
          {TABS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              onClick={() => setTab(value)}
              className={cn(
                "-mb-px border-b-2 pb-1.5 text-sm transition-colors",
                tab === value
                  ? "border-foreground font-medium text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === "files" && <FilesPage />}

        {tab === "todos" && (
          /*
            The todo panel is one hairline-bordered block whose header, composer,
            toolbar, rows and footer are separated by the same 1px rule. Nothing
            floats inside a padded card, which keeps the page reading like a
            code listing instead of a stock component demo.
          */
          <section className="border-x border-b border-border">
            <div className="border-b border-border px-3 py-3 sm:px-4">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <h2 className="text-base font-bold">Today's list</h2>
                <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                  <span>{remaining} remaining</span>
                  <span aria-hidden className="text-border">
                    ·
                  </span>
                  <span>{completed} completed</span>
                </div>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Every change is written to a Durable Object and synced to all clients in
                realtime.
              </p>
            </div>

            <form
              className="flex flex-col gap-2 border-b border-border px-3 py-3 sm:flex-row sm:items-center sm:px-4"
              onSubmit={handleAdd}
            >
              <Input
                value={text}
                onChange={(event) => setText(event.target.value)}
                placeholder="Add a todo and press Enter…"
                maxLength={500}
                aria-label="New todo"
                className="h-9 flex-1"
              />
              <Button
                type="submit"
                className="h-9 sm:w-20"
                disabled={submitting || text.trim().length === 0}
              >
                {submitting ? "Adding…" : "Add"}
              </Button>
            </form>

            {error && (
              <p className="border-b border-border px-3 py-2 text-xs text-destructive sm:px-4">
                [x] {error}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 sm:px-4">
              <div
                className="flex items-center gap-4"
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
                      "text-xs transition-colors",
                      filter === value
                        ? "text-foreground underline decoration-1 underline-offset-4"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="text-xs text-muted-foreground tabular-nums">
                {itemCount(all.length)}
              </span>
            </div>

            {todos === undefined ? (
              <div aria-label="Loading">
                {[0, 1, 2].map((index) => (
                  <div
                    key={index}
                    className="flex items-center gap-3 border-b border-border px-3 py-3 last:border-b-0 sm:px-4"
                  >
                    <div className="h-3 w-6 animate-pulse bg-muted" />
                    <div className="h-3 w-40 animate-pulse bg-muted" />
                  </div>
                ))}
              </div>
            ) : visible.length === 0 ? (
              <div className="px-3 py-10 sm:px-4">
                <p className="text-sm">
                  <span aria-hidden className="text-muted-foreground">
                    [+]
                  </span>{" "}
                  {filter === "all"
                    ? "No todos yet — write your first one."
                    : filter === "active"
                      ? "No active todos. Enjoy the quiet."
                      : "No completed todos yet."}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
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
                    className="group flex items-center gap-3 border-b border-border px-3 py-2.5 transition-colors last:border-b-0 hover:bg-surface-soft sm:px-4"
                  >
                    {/*
                      DESIGN.md replaces icon sets with ASCII markers, so the
                      checkbox is a real `role="checkbox"` button showing
                      `[ ]` / `[x]`: keyboard and screen-reader semantics are
                      kept, the icon font is not.
                    */}
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={todo.completed}
                      aria-label={
                        todo.completed ? "Mark as not completed" : "Mark as completed"
                      }
                      disabled={isOptimistic(todo)}
                      onClick={() => handleToggle(todo)}
                      className={cn(
                        "shrink-0 text-sm transition-colors disabled:opacity-40",
                        todo.completed
                          ? "text-foreground"
                          : "text-ash hover:text-foreground",
                      )}
                    >
                      {todo.completed ? "[x]" : "[ ]"}
                    </button>
                    <span
                      className={cn(
                        "min-w-0 flex-1 break-words text-sm",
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
                      className="shrink-0 text-xs text-stone transition-colors hover:text-destructive disabled:opacity-40"
                    >
                      [-]
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground sm:px-4">
              <span>
                {completed === 0
                  ? "No completed items"
                  : `Completed ${completed} / ${all.length}`}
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
        )}
      </main>

      {/*
        Footer sits at the bottom of the viewport on short pages so the demo
        never ends in a large empty band. One hairline rule, caption type, no
        centred marketing copy.
      */}
      <footer className="mx-auto mt-10 w-full max-w-[960px] px-5 pb-8 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span
              aria-hidden
              className={cn("font-medium", live ? "text-success" : "text-warning")}
            >
              {live ? "[ok]" : "[..]"}
            </span>
            Realtime sync over WebSocket
          </span>
          <span>
            <span className="hidden sm:inline">
              schema · query · mutation · storage ·{" "}
            </span>
            @vultro/core
          </span>
        </div>
      </footer>
    </div>
  );
}
