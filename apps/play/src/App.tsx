import { useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "../convex/_generated/api";
import type { Doc } from "../convex/_generated/dataModel";

/**
 * Todo 文档类型。
 *
 * 直接从 `convex/schema.ts` 推导，和 `ctx.db`、`api.todos.*` 使用同一份
 * DataModel；不要再手写一个字符串 `_id` 的宽松形状。
 */
type Todo = Doc<"todos">;

type Filter = "all" | "active" | "completed";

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

  const [text, setText] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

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
    <main className="app">
      <div className="glow" aria-hidden="true" />

      <header className="hero">
        <div className="brand">
          <span className="brand-mark">V</span>
          <span className="brand-name">Vultro</span>
        </div>
        <span className="badge">Convex API · Durable Objects</span>
        <h1>
          把今天要做的事
          <br />
          写下来。
        </h1>
        <p className="hero-sub">
          React + <code>convex/react</code> 实时订阅。每一次增删改都会通过
          Durable Object 的事务提交，再经 WebSocket 同步回来。
        </p>
      </header>

      <section className="card">
        <form className="composer" onSubmit={handleAdd}>
          <input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="添加一条 todo，回车提交…"
            maxLength={500}
            aria-label="新建 todo"
          />
          <button type="submit" disabled={submitting || text.trim().length === 0}>
            {submitting ? "添加中…" : "添加"}
          </button>
        </form>

        {error && <div className="error">{error}</div>}

        <div className="toolbar">
          <div className="filters" role="tablist" aria-label="过滤 todo">
            {(
              [
                ["all", "全部"],
                ["active", "进行中"],
                ["completed", "已完成"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={filter === value ? "active" : ""}
                onClick={() => setFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="stats">
            {remaining} 条待完成 · {completed} 条已完成
          </span>
        </div>

        {todos === undefined ? (
          <div className="loading" aria-label="加载中">
            <span />
            <span />
            <span />
          </div>
        ) : visible.length === 0 ? (
          <div className="empty">
            <div className="empty-icon">✓</div>
            <p>
              {filter === "all"
                ? "还没有 todo，先写一条吧。"
                : filter === "active"
                  ? "没有进行中的 todo，享受一下空闲。"
                  : "还没有完成的 todo。"}
            </p>
          </div>
        ) : (
          <ul className="todos">
            {visible.map((todo) => (
              <li key={todo._id} className={todo.completed ? "done" : ""}>
                <button
                  type="button"
                  className="check"
                  aria-label={todo.completed ? "标记为未完成" : "标记为已完成"}
                  aria-pressed={todo.completed}
                  disabled={isOptimistic(todo)}
                  onClick={() => handleToggle(todo)}
                >
                  {todo.completed ? "✓" : ""}
                </button>
                <span className="todo-text">{todo.text}</span>
                <button
                  type="button"
                  className="delete"
                  aria-label="删除 todo"
                  disabled={isOptimistic(todo)}
                  onClick={() => handleRemove(todo)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}

        <footer className="card-footer">
          <span>{all.length} 条 todo</span>
          <button
            type="button"
            className="clear"
            disabled={completed === 0}
            onClick={handleClearCompleted}
          >
            清除已完成
          </button>
        </footer>
      </section>

      <footer className="page-footer">
        <span className="pulse" />
        WebSocket 实时同步 · schema / query / mutation 全部由 @vultro/core 驱动
      </footer>
    </main>
  );
}
