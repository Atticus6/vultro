/**
 * `vultro create` 生成项目的文件模板。
 *
 * 只保留 todo 模板：与 plays/demo 一致的 Vite + React 界面，以及 Convex 后端函数。
 * 所有函数都是纯字符串渲染，方便测试直接断言生成内容。
 */
import { localize } from "./i18n.ts";

/** 渲染 todo 模板的 index.html。 */
export function renderTodoIndexHtml(name: string): string {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name} · Vultro Todo</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`;
}

/** 渲染 todo 模板的 React 入口：连接当前站点的 /convex 后端。 */
export function renderTodoMain(): string {
  return `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import App from "./App";
import "./styles.css";

/**
 * ${localize(
   "The page and backend are served by the same Vite dev server / Nitro app, so the client connects to the current origin's /convex prefix. Use VITE_CONVEX_URL when they are deployed separately.",
   "页面与后端由同一个 Vite dev server / Nitro 应用提供，因此客户端直接连接当前 origin 的 /convex 前缀；前后端分开部署时设置 VITE_CONVEX_URL。",
 )}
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
  return new URL("/convex", window.location.origin).href;
}

const client = new ConvexReactClient(resolveConvexUrl(), {
  skipConvexDeploymentUrlCheck: true,
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <ConvexProvider client={client}>
      <App />
    </ConvexProvider>
  </StrictMode>,
);
`;
}

/** 渲染与 plays/demo 一致的 Todo 页面；新项目保留独立的连接入口。 */
export function renderTodoApp(): string {
  return `import { useState, type FormEvent } from "react";
import { useConvexConnectionState, useMutation, useQuery } from "convex/react";
import { api } from "../convex/_generated/api";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 连接状态标签文案。 */
function connectionLabel(connected: boolean, everConnected: boolean): string {
  if (connected) return "实时连接";
  return everConnected ? "重连中…" : "连接中…";
}

export default function App() {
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
                    aria-label={\`切换 \${todo.text}\`}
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
                  aria-label={\`删除 \${todo.text}\`}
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
`;
}

/** 渲染 plays/demo 的 Todo 样式，保持模板与演示页面的视觉一致。 */
export function renderTodoStyles(): string {
  return `/* 演示页样式：轻量卡片布局，避免额外引入样式依赖。 */
:root {
  color-scheme: light dark;
  --bg: #f5f5f4;
  --card: #ffffff;
  --fg: #1c1917;
  --muted: #78716c;
  --line: #e7e5e4;
  --accent: #18181b;
  --accent-fg: #fafaf9;
  --danger: #b91c1c;
  --ok: #15803d;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #09090b;
    --card: #18181b;
    --fg: #fafafa;
    --muted: #a1a1aa;
    --line: #27272a;
    --accent: #fafafa;
    --accent-fg: #18181b;
    --danger: #f87171;
    --ok: #4ade80;
  }
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  background: var(--bg);
  color: var(--fg);
  font-family:
    Inter,
    ui-sans-serif,
    system-ui,
    -apple-system,
    "Segoe UI",
    sans-serif;
}

button,
input {
  font: inherit;
}

.page {
  min-height: 100vh;
  display: grid;
  place-items: start center;
  padding: 56px 16px;
}

.card {
  width: min(100%, 560px);
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 16px;
  padding: 28px;
  box-shadow: 0 18px 40px rgb(0 0 0 / 8%);
}

.card-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.eyebrow {
  margin: 0 0 6px;
  color: var(--muted);
  font-size: 12px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

h1 {
  margin: 0;
  font-size: 26px;
  letter-spacing: -0.02em;
}

.subtitle {
  margin: 8px 0 0;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.6;
}

code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.92em;
}

.status {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 4px 10px;
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
}

.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: currentcolor;
}

.status-online {
  color: var(--ok);
}

.add-form {
  display: flex;
  gap: 8px;
  margin-top: 24px;
}

.add-form input {
  flex: 1;
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 10px 12px;
  background: transparent;
  color: var(--fg);
  outline: none;
}

.add-form input:focus {
  border-color: var(--accent);
}

button {
  border: 0;
  border-radius: 10px;
  padding: 10px 16px;
  background: var(--accent);
  color: var(--accent-fg);
  cursor: pointer;
}

button:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.error {
  margin: 12px 0 0;
  color: var(--danger);
  font-size: 13px;
}

.placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 36px 0;
  color: var(--muted);
  font-size: 13px;
  text-align: center;
}

.spinner {
  width: 18px;
  height: 18px;
  border: 2px solid var(--line);
  border-top-color: var(--muted);
  border-radius: 999px;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.todo-list {
  list-style: none;
  margin: 20px 0 0;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 12px;
  overflow: hidden;
}

.todo-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 12px;
}

.todo-item + .todo-item {
  border-top: 1px solid var(--line);
}

.todo-item label {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1;
  min-width: 0;
  cursor: pointer;
}

.todo-item input[type="checkbox"] {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
}

.todo-item span {
  overflow-wrap: anywhere;
  font-size: 14px;
}

.todo-item.completed span {
  color: var(--muted);
  text-decoration: line-through;
}

.remove {
  flex: none;
  padding: 5px 9px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  font-size: 12px;
}

.remove:hover {
  border-color: var(--line);
  color: var(--danger);
}

.card-footer {
  display: flex;
  justify-content: space-between;
  margin-top: 18px;
  color: var(--muted);
  font-size: 12px;
}
`;
}

/** 渲染 todo 模板的 schema。 */
export function renderTodosSchema(): string {
  return `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  todos: defineTable({
    text: v.string(),
    completed: v.boolean(),
    createdAt: v.number(),
  }).index("by_createdAt", ["createdAt"]),
});
`;
}

/** 渲染 todo 模板的 Convex 函数（list / add / toggle / remove）。 */
export function renderTodosFunctions(): string {
  return `import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

/** ${localize(
    "List todos by creation time, newest first.",
    "按创建时间倒序列出待办。",
  )} */
export const list = query({
  args: {},
  handler: async (ctx) => {
    return ctx.db
      .query("todos")
      .withIndex("by_createdAt")
      .order("desc")
      .take(100);
  },
});

/** ${localize("Add a todo.", "新增待办。")} */
export const add = mutation({
  args: { text: v.string() },
  handler: async (ctx, args) => {
    const text = args.text.trim();
    if (!text) throw new Error("Todo text is required");
    return ctx.db.insert("todos", {
      text,
      completed: false,
      createdAt: Date.now(),
    });
  },
});

/** ${localize("Toggle the stored state or explicitly set the target state.", "按当前记录切换完成状态，也允许显式指定目标状态。")} */
export const toggle = mutation({
  args: { id: v.id("todos"), completed: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) throw new Error("Todo not found");
    await ctx.db.patch(args.id, { completed: args.completed ?? !todo.completed });
  },
});

/** ${localize("Delete a todo.", "删除待办。")} */
export const remove = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.id);
  },
});
`;
}
