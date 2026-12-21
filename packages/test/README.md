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

| 选项                            | 说明                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------- |
| `modules`                       | 模块表；key 可以是 `"todos.ts"` / `"../convex/todos.ts"` / `"todos"`，会归一化成模块名 |
| `schema`                        | 显式 schema；不传时从 `schema` 模块自动发现                                            |
| `identity`                      | 默认身份，`ctx.auth.getUserIdentity()` 返回它                                          |
| `onCommit`                      | 每次成功提交后回调版本号                                                               |
| `components`                    | 传入项目的组件注册树，按组件命名空间隔离表和函数                                       |
| `http` / `crons`                | HTTP router / cron 入口，也可从相应模块的默认导出读取                                  |
| `adminToken` / `prefix`         | 传给内存引擎的管理 token 和 HTTP 挂载前缀                                              |
| `convexAuth` / `initialEnvVars` | 为官方 Auth 测试提供测试签名配置与初始环境变量                                         |
| `timer`                         | 可接管定时器，再用 `t.runtime.runDueJobs()` 手动推进测试调度                           |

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

- 函数引用支持字符串、`makeFunctionReference()` 和生成的 `api.x.y`；
- internal 函数可以直接调用（测试调用方受信任）；
- 每个 backend 完全隔离；
- 别名：`createTestFlat` / `createTestRuntime`。

`createTestBackend` 同步返回，Engine 在后台初始化。调用 query、mutation 或 action
会等待初始化；直接读取 `t.runtime` 前请先 `await t.ready`。
