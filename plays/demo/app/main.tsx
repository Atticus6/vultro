import { StrictMode, type FormEvent, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ConvexProvider,
  ConvexReactClient,
  useConvexConnectionState,
  useMutation,
  useQuery,
} from "convex/react";
import { api } from "../convex/_generated/api";
import "./styles.css";

/**
 * 演示前端入口：使用官方 convex/react hooks 读写 Nitro 里的 /convex 后端。
 *
 * - useQuery(api.todos.list)：订阅列表，后端 todo 变更会实时推到这个页面；
 * - useMutation(api.todos.add / toggle / remove)：提交操作并等待结果；
 * - useConvexConnectionState()：展示 WebSocket 实时连接状态。
 */

/**
 * 读取后端地址并解析成浏览器可连接的绝对地址。
 *
 * - Nitro / Vite 开发时由插件注入 import.meta.env.VITE_CONVEX_URL；
 * - 独立 Bun 前端（bun index.html）没有 import.meta.env，回退到 CLI dev 默认的
 *   127.0.0.1:3100（页面在 localhost 时也使用 127.0.0.1，避免 IPv6 解析差异）。
 */
function resolveConvexUrl(): string {
  const injected = (
    import.meta as ImportMeta & {
      env?: Record<string, string | undefined>;
    }
  ).env?.VITE_CONVEX_URL;
  if (typeof injected === "string" && injected.length > 0) {
    return new URL(injected, window.location.origin).href;
  }
  const host =
    window.location.hostname === "localhost"
      ? "127.0.0.1"
      : window.location.hostname;
  return `http://${host}:3100`;
}

/** 非 convex.cloud 本地/自定义域名需要跳过官方部署地址格式检查。 */
const convex = new ConvexReactClient(resolveConvexUrl(), {
  skipConvexDeploymentUrlCheck: true,
});

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 连接状态标签文案。 */
function connectionLabel(connected: boolean, everConnected: boolean): string {
  if (connected) return "实时连接";
  return everConnected ? "重连中…" : "连接中…";
}

function App() {
  const todos = useQuery(api.todos.list);
  const addTodo = useMutation(api.todos.add);
  const toggleTodo = useMutation(api.todos.toggle);
  const removeTodo = useMutation(api.todos.remove);
  const connection = useConvexConnectionState();

  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** 统一捕获 mutation 错误，展示在表单下方。 */
  async function run(action: () => Promise<unknown>) {
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(messageOf(cause));
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = text.trim();
    if (!value || pending) return;
    setPending(true);
    setError(null);
    try {
      await addTodo({ text: value });
      setText("");
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setPending(false);
    }
  }

  const remaining = todos?.filter((todo) => !todo.completed).length ?? 0;
  const completed = (todos?.length ?? 0) - remaining;

  return (
    <main className="page">
      <section className="card">
        <header className="card-header">
          <div>
            <p className="eyebrow">Vultro · Nitro demo</p>
            <h1>Todo list</h1>
            <p className="subtitle">
              React + <code>convex/react</code> hooks：<code>useQuery</code>{" "}
              实时订阅，<code>useMutation</code> 写入。
            </p>
          </div>
          <span
            className={
              connection.isWebSocketConnected
                ? "status status-online"
                : "status"
            }
          >
            <span className="status-dot" />
            {connectionLabel(
              connection.isWebSocketConnected,
              connection.hasEverConnected,
            )}
          </span>
        </header>

        <form className="add-form" onSubmit={handleSubmit}>
          <input
            aria-label="新的待办"
            autoComplete="off"
            disabled={pending}
            maxLength={500}
            onChange={(event) => setText(event.target.value)}
            placeholder="添加一条待办…"
            value={text}
          />
          <button disabled={pending || text.trim().length === 0} type="submit">
            {pending ? "添加中…" : "添加"}
          </button>
        </form>

        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}

        {todos === undefined ? (
          <div className="placeholder">
            <span className="spinner" />
            正在加载待办…
          </div>
        ) : todos.length === 0 ? (
          <div className="placeholder">
            <strong>还没有待办</strong>
            <span>在上面的输入框里添加第一条。</span>
          </div>
        ) : (
          <ul className="todo-list">
            {todos.map((todo) => (
              <li
                className={todo.completed ? "todo-item completed" : "todo-item"}
                key={todo._id}
              >
                <label>
                  <input
                    aria-label={`切换 ${todo.text}`}
                    checked={todo.completed}
                    disabled={pending}
                    onChange={() =>
                      void run(() => toggleTodo({ id: todo._id }))
                    }
                    type="checkbox"
                  />
                  <span>{todo.text}</span>
                </label>
                <button
                  aria-label={`删除 ${todo.text}`}
                  className="remove"
                  onClick={() => void run(() => removeTodo({ id: todo._id }))}
                  type="button"
                >
                  删除
                </button>
              </li>
            ))}
          </ul>
        )}

        <footer className="card-footer">
          <span>剩余 {remaining} 项</span>
          <span>已完成 {completed} 项</span>
        </footer>
      </section>
    </main>
  );
}

const container = document.getElementById("root");
if (!container) throw new Error("Missing #root element");

createRoot(container).render(
  <StrictMode>
    <ConvexProvider client={convex}>
      <App />
    </ConvexProvider>
  </StrictMode>,
);
