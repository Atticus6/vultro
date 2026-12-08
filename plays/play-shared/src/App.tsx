import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "convex/react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import { Checkbox } from "@vultro/ui/components/checkbox";
import { Input } from "@vultro/ui/components/input";
import { Separator } from "@vultro/ui/components/separator";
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
    <main className="min-h-screen bg-background px-4 py-10 sm:px-6 sm:py-16">
      <div className="mx-auto w-full max-w-3xl">
        {/*
          Top navigation: DESIGN.md's primary-nav is a 56px-tall text bar with
          only a hairline bottom border — no frosted glass, shadows, or colored
          logo tile.
        */}
        <nav className="mb-12 flex h-14 items-center justify-between gap-3 border-b border-border">
          <div className="flex min-w-0 items-center gap-3">
            <span aria-hidden className="text-sm font-bold">
              [v]
            </span>
            <span className="text-sm font-bold tracking-[0.24em]">VULTRO</span>
            <span className="hidden text-xs text-muted-foreground sm:inline">
              / realtime todo demo
            </span>
          </div>
          <Badge variant="outline">convex api · durable objects</Badge>
        </nav>

        <header className="mb-12 space-y-5">
          <p className="text-xs text-muted-foreground">
            <span className="text-foreground">[1]</span> A transactional todo demo running
            on Durable Objects
          </p>

          <h1 className="text-[2.375rem] leading-[1.5] font-bold">
            Write down what
            <br />
            you need to do today.
          </h1>
          <p className="max-w-xl text-base text-muted-foreground">
            React +{" "}
            <code className="rounded-sm bg-surface-card px-1.5 py-0.5 text-sm">
              convex/react
            </code>{" "}
            live subscriptions. Every insert, update, and delete commits through a Durable
            Object transaction and syncs back over WebSocket.
          </p>

          {/*
            The only dark surface on the page (DESIGN.md's hero-tui-mockup):
            near-black background, square corners, one slightly lighter prompt
            line inside. The dark block is a narrative device and is not reused
            for other cards, so the page does not turn into a dark theme.
          */}
          <div className="bg-surface-dark px-6 py-8 text-canvas sm:px-8 sm:py-10">
            <div className="mb-6 flex items-center justify-between text-xs text-canvas/50">
              <span>~/vultro · local</span>
              <span>tab · ctrl-p · ctrl-c</span>
            </div>
            <pre
              aria-hidden
              className="mb-6 overflow-x-auto text-xs leading-relaxed font-bold"
            >
              {String.raw`[ V U L T R O ]`}
            </pre>
            <div className="flex items-center gap-3 rounded-sm bg-surface-dark-elevated px-3 py-2 text-sm">
              <span className="text-mute">$</span>
              <span>vultro dev --local</span>
            </div>
            <div className="mt-4 space-y-1 text-xs text-canvas/60">
              <p>
                <span className="text-success">[ok]</span> runtime ready · do sqlite ·
                websocket
              </p>
              <p>
                <span className="text-info">[..]</span> awaiting mutations
              </p>
            </div>
          </div>
        </header>

        {/*
          Page switching uses two buttons instead of a router: this play is a
          single-page demo and adding a react-router dependency buys nothing.
          Both pages share one WebSocket connection, so switching tabs does not
          rebuild the Convex client.
        */}
        {/*
          DESIGN.md's button-tab: transparent background, square corners, and a
          1px bottom underline for the selected state instead of a solid pill.
          Native buttons keep the tab strip from growing with button padding and
          shadows.
        */}
        <div
          className="mb-6 flex items-center gap-6 border-b border-border"
          role="tablist"
          aria-label="Switch pages"
        >
          {(
            [
              ["todos", "Todos"],
              ["files", "Files"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              onClick={() => setTab(value)}
              className={cn(
                "-mb-px border-b px-0 py-2 text-sm font-medium transition-colors",
                tab === value
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === "files" && <FilesPage />}

        {tab === "todos" && (
          <Card>
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center justify-between gap-3">
                <span>Today's list</span>
                <span className="flex items-center gap-2">
                  <Badge variant="secondary">{remaining} remaining</Badge>
                  <Badge variant="outline">{completed} completed</Badge>
                </span>
              </CardTitle>
              <CardDescription>
                Every change is written to a Durable Object and synced to all clients in
                realtime.
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-4">
              <form className="flex flex-col gap-2 sm:flex-row" onSubmit={handleAdd}>
                <Input
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  placeholder="Add a todo and press Enter…"
                  maxLength={500}
                  aria-label="New todo"
                  className="h-9 flex-1"
                />
                <Button type="submit" disabled={submitting || text.trim().length === 0}>
                  {submitting ? "Adding…" : "Add"}
                </Button>
              </form>

              {error && <p className="text-sm text-destructive">{error}</p>}

              <Separator />

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div
                  className="flex flex-wrap items-center gap-1"
                  role="group"
                  aria-label="Filter todos"
                >
                  {FILTERS.map(([value, label]) => (
                    <Button
                      key={value}
                      type="button"
                      variant={filter === value ? "secondary" : "ghost"}
                      size="sm"
                      aria-pressed={filter === value}
                      onClick={() => setFilter(value)}
                    >
                      {label}
                    </Button>
                  ))}
                </div>
                <span className="text-xs text-muted-foreground">{all.length} todos</span>
              </div>

              {todos === undefined ? (
                <div className="space-y-2 py-2" aria-label="Loading">
                  {[0, 1, 2].map((index) => (
                    <div key={index} className="h-10 animate-pulse rounded-sm bg-muted" />
                  ))}
                </div>
              ) : visible.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 border border-dashed border-border px-6 py-12 text-center">
                  <div className="grid size-10 place-items-center rounded-sm bg-muted text-lg">
                    ✓
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {filter === "all"
                      ? "No todos yet — write your first one."
                      : filter === "active"
                        ? "No active todos. Enjoy the quiet."
                        : "No completed todos yet."}
                  </p>
                </div>
              ) : (
                <ul className="space-y-0">
                  {visible.map((todo) => (
                    <li
                      key={todo._id}
                      className="group flex items-center gap-3 border-b border-border px-1 py-2 transition-colors last:border-b-0 hover:bg-muted/60"
                    >
                      <Checkbox
                        checked={todo.completed}
                        disabled={isOptimistic(todo)}
                        onCheckedChange={() => handleToggle(todo)}
                        aria-label={
                          todo.completed ? "Mark as not completed" : "Mark as completed"
                        }
                      />
                      <span
                        className={cn(
                          "min-w-0 flex-1 break-words text-sm",
                          todo.completed && "text-muted-foreground line-through",
                        )}
                      >
                        {todo.text}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="opacity-60 transition-opacity group-hover:opacity-100"
                        aria-label="Delete todo"
                        disabled={isOptimistic(todo)}
                        onClick={() => handleRemove(todo)}
                      >
                        ×
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>

            <CardFooter className="justify-between gap-3 text-xs text-muted-foreground">
              <span>
                {completed === 0
                  ? "No completed items"
                  : `Completed ${completed} / ${all.length}`}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={completed === 0}
                onClick={handleClearCompleted}
              >
                Clear completed
              </Button>
            </CardFooter>
          </Card>
        )}

        <footer className="mt-10 flex items-center justify-center gap-2 border-t border-border pt-4 text-xs text-muted-foreground">
          <span className="text-success">[ok]</span>
          Realtime sync over WebSocket · schema / query / mutation powered by @vultro/core
        </footer>
      </div>
    </main>
  );
}
