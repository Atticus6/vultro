/**
 * `vultro create` 生成项目的文件模板。
 *
 * 只保留 todo 模板：Vite + React 前端、convex/ 后端函数和现代化样式。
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

/** 渲染 todo 模板的 React 页面：带筛选、进度、错误提示和响应式布局的现代 Todo 界面。 */
export function renderTodoApp(): string {
  return `import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "../convex/_generated/api";

type Filter = "all" | "active" | "completed";

/** 勾选图标。 */
function CheckIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12.5l4.2 4.2L19 7" />
    </svg>
  );
}

/** 输入框里的灵感图标。 */
function SparkleIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z" />
      <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z" />
    </svg>
  );
}

/** 添加图标。 */
function PlusIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** 删除图标。 */
function TrashIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5" />
    </svg>
  );
}

/** 实时 Todo 页面：展示查询、写入、完成切换、删除、筛选和进度。 */
export default function App() {
  const todos = useQuery(api.todos.list);
  const add = useMutation(api.todos.add);
  const toggle = useMutation(api.todos.toggle);
  const remove = useMutation(api.todos.remove);
  const [text, setText] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);

  function errorMessage(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = text.trim();
    if (!value || adding) return;
    setAdding(true);
    setError(null);
    try {
      await add({ text: value });
      setText("");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setAdding(false);
    }
  }

  const items = todos ?? [];
  const completedCount = items.filter((todo) => todo.completed).length;
  const remaining = items.length - completedCount;
  const progress =
    items.length === 0 ? 0 : Math.round((completedCount / items.length) * 100);
  const visibleTodos =
    filter === "all"
      ? items
      : filter === "active"
        ? items.filter((todo) => !todo.completed)
        : items.filter((todo) => todo.completed);
  const emptyTitle =
    filter === "completed"
      ? ${JSON.stringify(localize("Nothing completed yet", "还没有已完成的事项"))}
      : filter === "active"
        ? ${JSON.stringify(localize("All done!", "全部完成啦"))}
        : ${JSON.stringify(localize("No todos yet", "还没有待办"))};
  const emptyHint =
    filter === "completed"
      ? ${JSON.stringify(localize("Finish a task and it will show up here.", "完成一项待办后，它会出现在这里。"))}
      : filter === "active"
        ? ${JSON.stringify(localize("Take a breath and enjoy the clean slate.", "休息一下，享受清空后的轻松。"))}
        : ${JSON.stringify(localize("Add your first task above and make today lighter.", "在上面添加第一条待办，让今天更轻松。"))};

  async function clearCompleted() {
    if (clearing) return;
    const completed = items.filter((todo) => todo.completed);
    if (completed.length === 0) return;
    setClearing(true);
    setError(null);
    try {
      for (const todo of completed) await remove({ id: todo._id });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setClearing(false);
    }
  }

  return (
    <main className="app">
      <header className="hero">
        <div className="hero-top">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <CheckIcon />
            </span>
            <div>
              <p className="eyebrow">Vultro · Focus</p>
              <h1>${localize("Today's tasks", "今日待办")}</h1>
            </div>
          </div>
          <div className="stats-pill">
            <span className="stats-value">{remaining}</span>
            <span className="stats-label">${localize("remaining", "项待完成")}</span>
          </div>
        </div>
        <p className="subtitle">
          ${localize("A quiet place to capture what matters and finish it calmly.", "把重要的小事记下来，一件一件从容完成。")}
        </p>
        <div className="progress-row">
          <div
            className="progress-track"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
          >
            <span
              className="progress-fill"
              style={{ width: String(progress) + "%" }}
            />
          </div>
          <span className="progress-text">
            {completedCount} / {items.length} ${localize("done", "已完成")}
          </span>
        </div>
      </header>

      <form className="add-form" onSubmit={onSubmit}>
        <div className="input-wrap">
          <span className="input-icon" aria-hidden="true">
            <SparkleIcon />
          </span>
          <input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="${localize("What needs to be done?", "今天想完成什么？")}"
            aria-label="${localize("New todo", "新待办")}"
            autoComplete="off"
            maxLength={500}
            disabled={adding}
          />
        </div>
        <button
          className="add-button"
          type="submit"
          disabled={adding || text.trim().length === 0}
        >
          <PlusIcon />
          {adding ? "${localize("Adding...", "添加中…")}" : "${localize("Add todo", "添加待办")}"}
        </button>
      </form>

      {error ? (
        <p className="error-banner" role="alert">
          {error}
        </p>
      ) : null}

      <div className="toolbar">
        <div className="filters" role="tablist" aria-label="${localize("Filter todos", "筛选待办")}">
          <button
            type="button"
            role="tab"
            aria-selected={filter === "all"}
            className={filter === "all" ? "active" : undefined}
            onClick={() => setFilter("all")}
          >
            ${localize("All", "全部")} <span>{items.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "active"}
            className={filter === "active" ? "active" : undefined}
            onClick={() => setFilter("active")}
          >
            ${localize("Active", "进行中")} <span>{remaining}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "completed"}
            className={filter === "completed" ? "active" : undefined}
            onClick={() => setFilter("completed")}
          >
            ${localize("Completed", "已完成")} <span>{completedCount}</span>
          </button>
        </div>
        <button
          className="clear-button"
          type="button"
          onClick={() => void clearCompleted()}
          disabled={clearing || completedCount === 0}
        >
          ${localize("Clear completed", "清除已完成")}
        </button>
      </div>

      {todos === undefined ? (
        <div className="state-card">
          <span className="loader" aria-hidden="true" />
          ${localize("Loading your todos...", "正在加载待办…")}
        </div>
      ) : visibleTodos.length === 0 ? (
        <div className="empty-state">
          <span className="empty-icon" aria-hidden="true">
            <CheckIcon />
          </span>
          <strong>{emptyTitle}</strong>
          <span>{emptyHint}</span>
        </div>
      ) : (
        <ul className="todo-list" aria-live="polite">
          {visibleTodos.map((todo, index) => (
            <li
              key={todo._id}
              className={todo.completed ? "todo-item completed" : "todo-item"}
              style={{ animationDelay: String(index * 35) + "ms" }}
            >
              <label className="todo-check">
                <input
                  type="checkbox"
                  checked={todo.completed}
                  disabled={busyId === todo._id}
                  onChange={() => {
                    if (busyId) return;
                    setBusyId(todo._id);
                    setError(null);
                    void toggle({ id: todo._id, completed: !todo.completed })
                      .catch((cause) => setError(errorMessage(cause)))
                      .finally(() => setBusyId(null));
                  }}
                  aria-label={
                    (todo.completed
                      ? ${JSON.stringify(localize("Mark as active: ", "标记为未完成："))}
                      : ${JSON.stringify(localize("Mark as completed: ", "标记为已完成："))}) + todo.text
                  }
                />
                <span className="check-box" aria-hidden="true">
                  <CheckIcon />
                </span>
                <span className="todo-text">{todo.text}</span>
              </label>
              <button
                className="delete-button"
                type="button"
                disabled={busyId === todo._id}
                onClick={() => {
                  if (busyId) return;
                  setBusyId(todo._id);
                  setError(null);
                  void remove({ id: todo._id })
                    .catch((cause) => setError(errorMessage(cause)))
                    .finally(() => setBusyId(null));
                }}
                aria-label={
                  ${JSON.stringify(localize("Delete: ", "删除："))} + todo.text
                }
              >
                <TrashIcon />
                <span className="delete-label">${localize("Delete", "删除")}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <footer className="footer">
        <span>
          {remaining} ${localize("tasks left", "项待完成")}
        </span>
        <span className="footer-dot" aria-hidden="true" />
        <span>
          {completedCount} ${localize("completed", "项已完成")}
        </span>
      </footer>
    </main>
  );
}
`;
}

/** 渲染 todo 模板的样式：玻璃卡片、渐变进度条、自定义勾选框与响应式布局。 */
export function renderTodoStyles(): string {
  return `:root {
  color: #0f172a;
  background: #f6f7fb;
  font-family: "Inter", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont,
    "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-synthesis: none;
  text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased;
}

* {
  box-sizing: border-box;
}

html,
body,
#root {
  min-height: 100%;
}

body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px 16px;
  color: #0f172a;
  background:
    radial-gradient(circle at 15% 15%, rgba(99, 102, 241, 0.16), transparent 34rem),
    radial-gradient(circle at 85% 10%, rgba(236, 72, 153, 0.12), transparent 30rem),
    radial-gradient(circle at 50% 100%, rgba(56, 189, 248, 0.12), transparent 34rem),
    #f6f7fb;
}

button,
input {
  font: inherit;
}

button {
  cursor: pointer;
}

.app {
  width: min(760px, 100%);
  padding: clamp(24px, 4vw, 40px);
  border: 1px solid rgba(255, 255, 255, 0.9);
  border-radius: 32px;
  background: rgba(255, 255, 255, 0.86);
  box-shadow:
    0 32px 80px -28px rgba(79, 70, 229, 0.35),
    0 2px 8px rgba(15, 23, 42, 0.06);
  backdrop-filter: blur(24px);
}

.hero-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
}

.brand-mark {
  width: 46px;
  height: 46px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border-radius: 16px;
  color: #fff;
  background: linear-gradient(135deg, #6366f1, #8b5cf6 55%, #ec4899);
  box-shadow: 0 12px 24px -10px rgba(99, 102, 241, 0.65);
}

.brand-mark svg {
  width: 24px;
  height: 24px;
}

.eyebrow {
  margin: 0 0 4px;
  color: #4f46e5;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.16em;
  text-transform: uppercase;
}

h1 {
  margin: 0;
  font-size: clamp(28px, 4vw, 38px);
  font-weight: 800;
  line-height: 1.05;
  letter-spacing: -0.04em;
}

.subtitle {
  max-width: 46ch;
  margin: 14px 0 0;
  color: #64748b;
  font-size: 14px;
  line-height: 1.65;
}

.stats-pill {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  padding: 10px 16px;
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 18px;
  background: #fff;
  box-shadow: 0 10px 24px -18px rgba(15, 23, 42, 0.35);
}

.stats-value {
  color: #4f46e5;
  font-size: 26px;
  font-weight: 800;
  line-height: 1;
  letter-spacing: -0.04em;
  font-variant-numeric: tabular-nums;
}

.stats-label {
  margin-top: 4px;
  color: #64748b;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  white-space: nowrap;
}

.progress-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 22px;
}

.progress-track {
  flex: 1;
  height: 8px;
  overflow: hidden;
  border-radius: 999px;
  background: #e8ecf7;
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.06);
}

.progress-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, #6366f1, #8b5cf6, #ec4899);
  transition: width 0.35s cubic-bezier(0.22, 1, 0.36, 1);
}

.progress-text {
  color: #64748b;
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.add-form {
  display: flex;
  gap: 10px;
  margin-top: 26px;
}

.input-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
}

.input-icon {
  position: absolute;
  top: 50%;
  left: 16px;
  width: 18px;
  height: 18px;
  color: #818cf8;
  transform: translateY(-50%);
  pointer-events: none;
}

.input-icon svg {
  width: 100%;
  height: 100%;
}

.input-wrap input {
  width: 100%;
  height: 52px;
  padding: 0 16px 0 44px;
  border: 1px solid rgba(148, 163, 184, 0.3);
  border-radius: 16px;
  outline: none;
  background: rgba(255, 255, 255, 0.78);
  color: #0f172a;
  font-size: 14px;
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease,
    background 0.18s ease;
}

.input-wrap input::placeholder {
  color: #a0aec0;
}

.input-wrap input:focus {
  border-color: #818cf8;
  background: #fff;
  box-shadow: 0 0 0 4px rgba(99, 102, 241, 0.12);
}

.input-wrap input:disabled {
  opacity: 0.65;
}

.add-button {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 52px;
  padding: 0 20px;
  border: 0;
  border-radius: 16px;
  color: #fff;
  background: linear-gradient(135deg, #4f46e5, #7c3aed);
  box-shadow: 0 14px 28px -12px rgba(79, 70, 229, 0.7);
  font-size: 14px;
  font-weight: 700;
  white-space: nowrap;
  transition:
    transform 0.18s ease,
    box-shadow 0.18s ease,
    opacity 0.18s ease;
}

.add-button svg {
  width: 17px;
  height: 17px;
}

.add-button:hover:not(:disabled) {
  box-shadow: 0 18px 32px -12px rgba(79, 70, 229, 0.8);
  transform: translateY(-1px);
}

.add-button:active:not(:disabled) {
  transform: translateY(0);
}

.add-button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.error-banner {
  margin: 12px 0 0;
  padding: 11px 14px;
  border: 1px solid #fecdd3;
  border-radius: 12px;
  background: #fff1f2;
  color: #be123c;
  font-size: 13px;
  line-height: 1.5;
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 24px;
  flex-wrap: wrap;
}

.filters {
  display: inline-flex;
  gap: 4px;
  padding: 4px;
  border-radius: 14px;
  background: rgba(232, 236, 247, 0.72);
}

.filters button {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 14px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: #64748b;
  font-size: 12px;
  font-weight: 700;
  transition:
    background 0.18s ease,
    color 0.18s ease,
    box-shadow 0.18s ease;
}

.filters button:hover {
  color: #0f172a;
}

.filters button.active {
  background: #fff;
  color: #4f46e5;
  box-shadow: 0 4px 10px -6px rgba(15, 23, 42, 0.25);
}

.filters button span {
  min-width: 20px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.16);
  font-size: 10px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
}

.filters button.active span {
  background: #eef2ff;
}

.clear-button {
  height: 34px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-radius: 10px;
  background: transparent;
  color: #64748b;
  font-size: 12px;
  font-weight: 700;
  transition:
    color 0.18s ease,
    background 0.18s ease,
    border-color 0.18s ease;
}

.clear-button:hover:not(:disabled) {
  border-color: #fecdd3;
  background: #fff1f2;
  color: #e11d48;
}

.clear-button:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.todo-list {
  display: grid;
  gap: 10px;
  max-height: 420px;
  margin: 16px 0 0;
  padding: 0 4px 0 0;
  overflow-y: auto;
  list-style: none;
  scrollbar-color: #cbd5e1 transparent;
  scrollbar-width: thin;
}

.todo-list::-webkit-scrollbar {
  width: 6px;
}

.todo-list::-webkit-scrollbar-thumb {
  border-radius: 999px;
  background: #cbd5e1;
}

.todo-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.72);
  box-shadow: 0 6px 18px -16px rgba(15, 23, 42, 0.35);
  animation: item-in 0.28s cubic-bezier(0.22, 1, 0.36, 1) both;
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease,
    transform 0.18s ease,
    background 0.18s ease;
}

.todo-item:hover {
  border-color: rgba(129, 140, 248, 0.45);
  background: #fff;
  box-shadow: 0 12px 26px -18px rgba(79, 70, 229, 0.45);
  transform: translateY(-1px);
}

.todo-item.completed {
  background: rgba(248, 250, 252, 0.78);
}

.todo-item.completed:hover {
  background: #fff;
}

.todo-check {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  cursor: pointer;
}

.todo-check input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.check-box {
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border: 2px solid #cbd5e1;
  border-radius: 8px;
  background: #fff;
  color: #fff;
  transition:
    border-color 0.18s ease,
    background 0.18s ease,
    box-shadow 0.18s ease,
    transform 0.18s ease;
}

.check-box svg {
  width: 14px;
  height: 14px;
  opacity: 0;
  transform: scale(0.5);
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}

.todo-check:hover .check-box {
  border-color: #818cf8;
}

.todo-check input:focus-visible + .check-box {
  box-shadow: 0 0 0 4px rgba(99, 102, 241, 0.18);
}

.todo-check input:checked + .check-box {
  border-color: transparent;
  background: linear-gradient(135deg, #6366f1, #8b5cf6);
  box-shadow: 0 8px 16px -10px rgba(99, 102, 241, 0.8);
}

.todo-check input:checked + .check-box svg {
  opacity: 1;
  transform: scale(1);
}

.todo-check input:disabled + .check-box {
  opacity: 0.55;
}

.todo-text {
  min-width: 0;
  color: #1e293b;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.45;
  overflow-wrap: anywhere;
  transition: color 0.18s ease;
}

.todo-item.completed .todo-text {
  color: #94a3b8;
  text-decoration: line-through;
  text-decoration-color: rgba(148, 163, 184, 0.65);
}

.delete-button {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: #94a3b8;
  font-size: 11px;
  font-weight: 700;
  opacity: 0;
  transform: translateX(4px);
  transition:
    opacity 0.18s ease,
    transform 0.18s ease,
    color 0.18s ease,
    background 0.18s ease,
    border-color 0.18s ease;
}

.delete-button svg {
  width: 15px;
  height: 15px;
}

.todo-item:hover .delete-button,
.todo-item:focus-within .delete-button,
.delete-button:focus-visible {
  opacity: 1;
  transform: translateX(0);
}

.delete-button:hover:not(:disabled) {
  border-color: #fecdd3;
  background: #fff1f2;
  color: #e11d48;
}

.delete-button:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.state-card,
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  margin-top: 16px;
  padding: 36px 20px;
  border: 1px dashed rgba(148, 163, 184, 0.4);
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.55);
  color: #64748b;
  text-align: center;
}

.state-card {
  flex-direction: row;
  gap: 10px;
  font-size: 13px;
  font-weight: 600;
}

.loader {
  width: 16px;
  height: 16px;
  border: 2px solid #c7d2fe;
  border-top-color: #4f46e5;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

.empty-state {
  gap: 8px;
  animation: item-in 0.28s ease both;
}

.empty-icon {
  width: 52px;
  height: 52px;
  margin-bottom: 4px;
  display: grid;
  place-items: center;
  border-radius: 18px;
  background: #eef2ff;
  color: #4f46e5;
}

.empty-icon svg {
  width: 24px;
  height: 24px;
}

.empty-state strong {
  color: #1e293b;
  font-size: 15px;
  font-weight: 700;
}

.empty-state span {
  max-width: 34ch;
  font-size: 13px;
  line-height: 1.55;
}

.footer {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid rgba(148, 163, 184, 0.16);
  color: #64748b;
  font-size: 12px;
  font-weight: 600;
  flex-wrap: wrap;
}

.footer-dot {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: #cbd5e1;
}

@keyframes item-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@media (hover: none) {
  .delete-button {
    opacity: 1;
    transform: none;
  }
}

@media (max-width: 560px) {
  body {
    align-items: flex-start;
    padding: 16px;
  }

  .app {
    padding: 20px;
    border-radius: 24px;
  }

  .hero-top {
    gap: 12px;
  }

  .stats-pill {
    padding: 8px 12px;
  }

  .add-form {
    flex-direction: column;
  }

  .add-button {
    width: 100%;
    justify-content: center;
  }

  .delete-label {
    display: none;
  }

  .delete-button {
    padding: 0 8px;
    opacity: 1;
    transform: none;
  }

  .todo-list {
    max-height: 50vh;
  }
}

@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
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

/** ${localize("Toggle the completed state.", "切换完成状态。")} */
export const toggle = mutation({
  args: { id: v.id("todos"), completed: v.boolean() },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { completed: args.completed });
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
