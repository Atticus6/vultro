/** Todo 模板的页面与样式；Convex 连接入口由各模板共用。 */

/** 渲染实时 Todo 列表。列表状态由 Convex 订阅提供，不在客户端另存一份。 */
export function renderTodoApp(): string {
  return `import { useState } from "react";
import { useConvexConnectionState, useMutation, useQuery } from "convex/react";
import { Button } from "@ui-sdk/react/button";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { api } from "../convex/_generated/api";
import { AddTodo } from "./AddTodo";

export default function App() {
  const todos = useQuery(api.todos.list);
  const add = useMutation(api.todos.add);
  const toggle = useMutation(api.todos.toggle);
  const remove = useMutation(api.todos.remove);
  const connection = useConvexConnectionState();
  const [error, setError] = useState<string>();
  const completed = todos?.filter((todo) => todo.completed).length ?? 0;
  const online = connection.isWebSocketConnected;

  async function run(action: () => Promise<unknown>) {
    setError(undefined);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed.");
    }
  }

  return (
    <>
      <header className="app-bar">
        <div className="frame app-bar-inner">
          <span className="brand"><span className="brand-mark" aria-hidden="true">V</span> Vultro</span>
          <span className="status" data-online={online} role="status">
            <span className="status-dot" aria-hidden="true" />
            {online ? "Live" : connection.hasEverConnected ? "Reconnecting" : "Connecting"}
          </span>
        </div>
      </header>
      <main className="frame page">
        <div className="page-heading">
          <div>
            <h1>Todo list</h1>
            <p className="muted">Manage your tasks. Changes sync in real time.</p>
          </div>
          <Button className="button primary" onClick={() => void AddTodo.call({ add })}>
            <span aria-hidden="true">+</span> Add todo
          </Button>
        </div>
        {error ? <p className="error" role="alert">{error}</p> : null}
        <section className="panel" aria-labelledby="tasks-heading" aria-busy={todos === undefined}>
          <h2 id="tasks-heading">Tasks</h2>
          {todos === undefined ? (
            <p className="empty muted" role="status">Loading tasks…</p>
          ) : todos.length === 0 ? (
            <div className="empty"><strong>No tasks yet</strong><p className="muted">Add a todo to get started.</p></div>
          ) : (
            <ul className="tasks">
              {todos.map((todo) => (
                <li key={todo._id} className="task" data-completed={todo.completed}>
                  <label className="task-label">
                    <Checkbox className="checkbox" aria-label={todo.text} checked={todo.completed}
                      onCheckedChange={(checked) => void run(() => toggle({ id: todo._id, completed: checked === true }))}>
                      <CheckboxIndicator aria-hidden="true">✓</CheckboxIndicator>
                    </Checkbox>
                    <span>{todo.text}</span>
                  </label>
                  <Button className="button remove" aria-label={\`Delete \${todo.text}\`}
                    onClick={() => void run(() => remove({ id: todo._id }))}>Delete</Button>
                </li>
              ))}
            </ul>
          )}
          {todos ? <footer className="panel-footer">{todos.length - completed} remaining · {completed} completed</footer> : null}
        </section>
        <AddTodo />
      </main>
    </>
  );
}
`;
}

/** 渲染新增待办弹窗；写入失败时保留输入，让用户直接重试。 */
export function renderAddTodo(): string {
  return `import { useState, type FormEvent } from "react";
import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogContent, DialogTitle } from "@ui-sdk/react/dialog";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { createCallable } from "react-call";

/** Keep the form open on failure so the user can correct the input or retry. */
export const AddTodo = createCallable<{ add: (args: { text: string }) => Promise<unknown> }>(({ call, add }) => {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = text.trim();
    if (!value || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await add({ text: value });
      call.end();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add the task.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open, details) => {
      if (open) return;
      if (pending) details.cancel();
      else call.end();
    }}>
      <DialogContent className="dialog" initialFocus="#todo-text">
        <DialogTitle className="dialog-title">Add todo</DialogTitle>
        <form onSubmit={submit}>
          <Field className="field">
            <FieldLabel>Task</FieldLabel>
            <Input id="todo-text" autoComplete="off" maxLength={500}
              readOnly={pending} value={text} onChange={(event) => setText(event.target.value)} />
          </Field>
          {error ? <p className="error" role="alert">{error}</p> : null}
          <div className="dialog-actions">
            <Button type="button" className="button outline" disabled={pending} onClick={() => call.end()}>Cancel</Button>
            <Button type="submit" className="button primary" disabled={pending || !text.trim()}>
              {pending ? "Adding…" : "Add todo"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
});
`;
}

/** 使用 Dashboard 的语义配色和布局尺寸，同时保持独立脚手架无需依赖私有 UI 包。 */
export function renderTodoStyles(): string {
  return `@import "@ui-sdk/core/layer.css";

/* Match the Dashboard's neutral surfaces, semantic colors and control radii. */
:root {
  color-scheme: light dark;
  --background: light-dark(#fafafa, #161616);
  --card: light-dark(#fff, #242424);
  --foreground: light-dark(#161616, #fafafa);
  --muted: light-dark(#5c5c5c, #aeaeae);
  --hover: light-dark(#f2f2f2, #2e2e2e);
  --border: light-dark(rgb(0 0 0 / 10%), rgb(255 255 255 / 12%));
  --input: light-dark(#858585, #858585);
  --ring: light-dark(#034cff, #7fa3ff);
  --success: light-dark(#168345, #56d889);
  --danger: light-dark(#b32820, #ff897f);
  --primary-text: light-dark(#fff, #161616);
  font: 14px/1.5 Inter, ui-sans-serif, system-ui, sans-serif;
  color: var(--foreground);
  background: var(--background);
}

*, *::before, *::after { box-sizing: border-box; }
body, h1, h2, p { margin: 0; }
button, input { font: inherit; }
:where(button, input, [role="checkbox"]):focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
.frame { width: min(100% - 2rem, 62rem); margin-inline: auto; }
.app-bar { border-bottom: 1px solid var(--border); background: var(--card); }
.app-bar-inner, .page-heading, .task, .task-label, .dialog-actions {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}
.app-bar-inner { justify-content: space-between; min-height: 3.25rem; }
.brand, .status { display: flex; align-items: center; gap: 0.5rem; }
.brand { font-weight: 650; }
.brand-mark {
  display: grid;
  place-items: center;
  width: 1.5rem;
  height: 1.5rem;
  border-radius: 5px;
  background: var(--foreground);
  color: var(--primary-text);
  font-size: 12px;
}
.status, .muted, .panel-footer { color: var(--muted); }
.status-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.status[data-online="true"] .status-dot { color: var(--success); }
.page { padding-block: clamp(1.5rem, 4vw, 3rem); }
.page-heading { justify-content: space-between; flex-wrap: wrap; margin-bottom: 1.25rem; }
h1 { font-size: 1.5rem; font-weight: 650; }
.panel, .dialog { border: 1px solid var(--border); border-radius: 8px; background: var(--card); }
.panel h2, .panel-footer { padding: 0.75rem 1rem; }
.panel h2 { font-size: 1rem; border-bottom: 1px solid var(--border); }
.panel-footer { border-top: 1px solid var(--border); font-size: 13px; }
.tasks { list-style: none; margin: 0; padding: 0; }
.task { justify-content: space-between; padding: 0.25rem 1rem; }
.task + .task { border-top: 1px solid var(--border); }
.task:hover { background: var(--hover); }
.task-label { min-width: 0; min-height: 44px; cursor: pointer; overflow-wrap: anywhere; }
.task[data-completed="true"] .task-label > span:last-child { color: var(--muted); text-decoration: line-through; }
.checkbox { display: grid; place-items: center; flex: 0 0 1rem; height: 1rem; border: 1px solid var(--input); border-radius: 4px; }
.checkbox[data-checked] { color: var(--primary-text); background: var(--foreground); border-color: var(--foreground); }
.button { min-height: 44px; padding: 0 0.75rem; border: 1px solid transparent; border-radius: 6px; font-weight: 530; cursor: pointer; }
.button:disabled { opacity: 0.5; cursor: not-allowed; }
.primary { color: var(--primary-text); background: var(--foreground); }
.primary:hover:not(:disabled) { opacity: 0.85; }
.outline, .remove { color: var(--foreground); background: transparent; }
.outline { border-color: var(--border); }
.remove:hover { color: var(--danger); }
.outline:hover { background: var(--hover); }
.empty { text-align: center; padding: 3rem 1rem; }
.error { color: var(--danger); margin-bottom: 0.75rem; }
.dialog { width: min(26rem, 100% - 2rem); inset: 0; margin: auto; padding: 1.25rem; color: var(--foreground); }
.dialog::backdrop { background: rgb(0 0 0 / 48%); }
.dialog-title { font-size: 1.125rem; font-weight: 650; margin: 0 0 1rem; }
.field { display: grid; gap: 0.375rem; margin-bottom: 1rem; }
.field input { width: 100%; min-height: 44px; border-radius: 6px; border: 1px solid var(--input); padding: 0 0.625rem; color: var(--foreground); background: var(--background); }
.dialog-actions { justify-content: flex-end; }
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

/** List todos by creation time, newest first. */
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

/** Add a todo. */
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

/** Toggle the stored state or explicitly set the target state. */
export const toggle = mutation({
  args: { id: v.id("todos"), completed: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) throw new Error("Todo not found");
    await ctx.db.patch(args.id, { completed: args.completed ?? !todo.completed });
  },
});

/** Delete a todo. */
export const remove = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.id);
  },
});
`;
}
