# @vultro/test

内存版测试后端：每个 backend 一个 `bun:sqlite` 内存库 + 一个真实 `Engine`，

## 快速开始

```ts
import { createTestBackend } from "@vultro/test";

import schema from "../convex/schema";
import * as todos from "../convex/todos";

const t = createTestBackend({
  modules: { "todos.ts": todos, "schema.ts": { default: schema } },
});

try {
  await t.mutation("todos:add", { text: "hi" });
  expect(await t.query("todos:list")).toHaveLength(1);
} finally {
  await t.close();
}
```

## API

`createTestBackend(options)`（同步创建，Engine 懒初始化）：

| 选项       | 说明                                                                                   |
| ---------- | -------------------------------------------------------------------------------------- |
| `modules`  | 模块表；key 可以是 `"todos.ts"` / `"../convex/todos.ts"` / `"todos"`，会归一化成模块名 |
| `schema`   | 显式 schema；不传时从 `schema` 模块自动发现                                            |
| `identity` | 默认身份，`ctx.auth.getUserIdentity()` 返回它                                          |
| `onCommit` | 每次成功提交后回调版本号                                                               |

方法：

```ts
await t.query("todos:list");
await t.mutation("todos:add", { text: "hi" });
await t.action("todos:summary");

await t.run(async (ctx) => ctx.db.insert("todos", { text: "seeded" }));

const asAda = t.withIdentity({ subject: "ada", email: "ada@example.com" });
await asAda.query("todos:whoami");

await t.ready; // 需要直接拿 Engine 时
t.runtime; // 初始化完成后的 Engine
await t.close(); // 幂等
```

- 函数引用支持字符串、`makeFunctionReference()`、`api.x.y`（Proxy 返回字符串）；
- internal 函数可以直接调用（测试调用方受信任）；
- 每个 backend 完全隔离；
- 别名：`createTestFlat` / `createTestRuntime`。

## 与 vultro 的 @vultro/test 的差异

- 没有组件（components）、WASM fetch 注入；flat 的引擎尚不支持这些；
- 参数 / 文档 validator 运行时校验还没有实现，因此不会出现 vultro 里的
  `expected string` 校验错误用例；
- `createTestBackend` 仍是同步创建，但 Engine 初始化是异步的：
  第一次调用方法会 await，直接读 `t.runtime` 前请先 `await t.ready`。
