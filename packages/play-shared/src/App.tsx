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
 * Todo 文档类型。
 *
 * 直接从 `convex/schema.ts` 推导，和 `ctx.db`、`api.todos.*` 使用同一份
 * DataModel；不要再手写一个字符串 `_id` 的宽松形状。
 */
type Todo = Doc<"todos">;

type Filter = "all" | "active" | "completed";

/** 工具栏过滤器；保持顺序稳定，避免每次渲染重新创建。 */
const FILTERS = [
  ["all", "全部"],
  ["active", "进行中"],
  ["completed", "已完成"],
] as const;

function tempId(): Todo["_id"] {
  const value =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `optimistic-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  // 临时 ID 只存在于乐观本地状态；服务端 Transition 会用真实 Id 替换它。
  return value as Todo["_id"];
}

/**
 * 乐观新增使用临时 UUID；它不是服务端合法文档 ID，因此在服务端
 * Transition 把它替换成真实 ID 之前，禁止对它执行 toggle/delete。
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
 * Todo List 主界面。
 *
 * `useQuery(api.todos.list)` 通过 WebSocket 实时订阅 `todos` 表；
 * 增删改使用 `useMutation` + 乐观更新，服务端 Transition 返回后自动校正。
 */
export default function App() {
  const todos = useQuery(api.todos.list);
  const addMutation = useMutation(api.todos.add);
  const toggleMutation = useMutation(api.todos.toggle);
  const removeMutation = useMutation(api.todos.remove);
  const clearMutation = useMutation(api.todos.clearCompleted);

  /** 当前页面标签：待办清单 / 文件管理。 */
  const [tab, setTab] = useState<"todos" | "files">("todos");
  const [text, setText] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  /**
   * e2e 用的水合完成标记。
   *
   * effect 只在客户端 commit 之后执行，此时表单的 onChange 等事件监听器
   * 已经挂好；SSR 输出不含这个属性。E2E 用它判断「可以安全输入」，
   * 比依赖框架内部的 `$_TSR.hydrated` 时机更可靠（后者属于 TanStack 的
   * 实现细节，可能在 React 提交监听器之前就翻转）。
   */
  useEffect(() => {
    document.documentElement.dataset.vultroHydrated = "true";
  }, []);

  /**
   * 乐观更新：点击后立即改本地 query 结果，等服务端 Transition 回来后再
   * 用真实数据覆盖。Convex 客户端的 `withOptimisticUpdate` 与我们的
   * MutationResponse / Transition 顺序完全兼容。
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
    <main className="relative min-h-screen overflow-hidden px-4 py-12 sm:px-6 sm:py-20">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-96 bg-[radial-gradient(circle_at_50%_0%,rgba(249,115,22,0.16),transparent_60%)]" />

      <div className="relative mx-auto w-full max-w-2xl">
        <header className="mb-10 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="grid size-9 place-items-center rounded-xl bg-gradient-to-br from-orange-400 to-orange-600 text-sm font-black text-orange-950 shadow-lg shadow-orange-500/20">
              V
            </div>
            <span className="text-lg font-semibold tracking-tight">Vultro</span>
            <Badge variant="secondary">Convex API · Durable Objects</Badge>
          </div>

          <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">
            把今天要做的事
            <br />
            写下来。
          </h1>
          <p className="max-w-xl text-sm leading-7 text-muted-foreground sm:text-base">
            React +{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 text-xs">convex/react</code>{" "}
            实时订阅。每一次增删改都会通过 Durable Object 的事务提交，再经 WebSocket
            同步回来。
          </p>
        </header>

        {/*
          页面切换用两个按钮而不是引入路由：play 是单页示例，多一个
          react-router 依赖没有收益。两个页面共用同一份 WebSocket 连接，
          切换标签不会重建 Convex 客户端。
        */}
        <div
          className="mb-4 flex items-center gap-1"
          role="tablist"
          aria-label="页面切换"
        >
          {(
            [
              ["todos", "待办清单"],
              ["files", "文件"],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              variant={tab === value ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setTab(value)}
            >
              {label}
            </Button>
          ))}
        </div>

        {tab === "files" && <FilesPage />}

        {tab === "todos" && (
          <Card>
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center justify-between gap-3">
                <span>今日清单</span>
                <span className="flex items-center gap-2">
                  <Badge variant="secondary">{remaining} 待完成</Badge>
                  <Badge variant="outline">{completed} 已完成</Badge>
                </span>
              </CardTitle>
              <CardDescription>
                所有变更都会写入 Durable Object，并实时同步到所有客户端。
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-4">
              <form className="flex flex-col gap-2 sm:flex-row" onSubmit={handleAdd}>
                <Input
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  placeholder="添加一条 todo，回车提交…"
                  maxLength={500}
                  aria-label="新建 todo"
                  className="h-9 flex-1"
                />
                <Button type="submit" disabled={submitting || text.trim().length === 0}>
                  {submitting ? "添加中…" : "添加"}
                </Button>
              </form>

              {error && <p className="text-sm text-destructive">{error}</p>}

              <Separator />

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div
                  className="flex flex-wrap items-center gap-1"
                  role="group"
                  aria-label="过滤 todo"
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
                <span className="text-xs text-muted-foreground">
                  {all.length} 条 todo
                </span>
              </div>

              {todos === undefined ? (
                <div className="space-y-2 py-2" aria-label="加载中">
                  {[0, 1, 2].map((index) => (
                    <div key={index} className="h-10 animate-pulse rounded-lg bg-muted" />
                  ))}
                </div>
              ) : visible.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-6 py-12 text-center">
                  <div className="grid size-10 place-items-center rounded-full bg-muted text-lg">
                    ✓
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {filter === "all"
                      ? "还没有 todo，先写一条吧。"
                      : filter === "active"
                        ? "没有进行中的 todo，享受一下空闲。"
                        : "还没有完成的 todo。"}
                  </p>
                </div>
              ) : (
                <ul className="space-y-1">
                  {visible.map((todo) => (
                    <li
                      key={todo._id}
                      className="group flex items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-muted/60"
                    >
                      <Checkbox
                        checked={todo.completed}
                        disabled={isOptimistic(todo)}
                        onCheckedChange={() => handleToggle(todo)}
                        aria-label={todo.completed ? "标记为未完成" : "标记为已完成"}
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
                        aria-label="删除 todo"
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
                {completed === 0 ? "没有已完成项" : `已完成 ${completed} / ${all.length}`}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={completed === 0}
                onClick={handleClearCompleted}
              >
                清除已完成
              </Button>
            </CardFooter>
          </Card>
        )}

        <footer className="mt-8 flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <span className="size-2 rounded-full bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.7)]" />
          WebSocket 实时同步 · schema / query / mutation 全部由 @vultro/core 驱动
        </footer>
      </div>
    </main>
  );
}
