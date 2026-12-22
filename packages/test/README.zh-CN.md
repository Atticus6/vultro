# @vultro/test

[English](README.md)

用于 `bun:test` 的隔离后端。每次调用 `createTestBackend()` 都创建独立的 `bun:sqlite` 内存库、内存键值存储和真实的 `@vultro/core` 引擎。测试函数及其数据库行为时无需启动服务。

## 快速开始

```ts
import { expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import schema from "../convex/schema";
import * as todos from "../convex/todos";

test("新增待办", async () => {
  const backend = createTestBackend({ schema, modules: { todos } });
  try {
    await backend.mutation("todos:add", { text: "编写测试" });
    expect(await backend.query("todos:list")).toHaveLength(1);
  } finally {
    await backend.close();
  }
});
```

示例使用 [Demo 的 Todo 函数](../../plays/demo/convex/todos.ts)，在项目中用 `bun test` 运行。

## API

- `query`、`mutation`、`action` 支持 `todos:list` 形式的路径、`makeFunctionReference()` 引用或生成的 `api` 引用。测试也可直接调用 internal 函数。
- `run(handler)` 提供 mutation 上下文，用于准备数据或检查状态。`withIdentity(identity)` 在同一后端实例中切换测试身份。
- `ready` 是返回引擎的 Promise；调用函数时会自动等待，直接读 `runtime` 前需要显式等待。测试结束后调用 `close()`，可重复调用。

| 选项                           | 用途                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `modules`、`schema`            | 函数模块表，键会被归一化为模块路径；省略 `schema` 时读取 `schema` 模块的默认导出 |
| `identity`、`onCommit`         | 默认测试身份，以及接收提交版本号的回调                                           |
| `components`                   | 组件注册树，按命名空间隔离表和函数                                               |
| `http`、`crons`                | HTTP router 和 cron 定义，也可从相应模块的默认导出读取                           |
| `adminToken`、`prefix`         | 测试引擎的管理密钥及 HTTP 路由挂载前缀                                           |
| `convexAuth`、`initialEnvVars` | 可选的认证配置及初始环境变量                                                     |
| `timer`                        | 自定义定时器，可用 `backend.runtime.runDueJobs()` 手动推进调度                   |

`createTestFlat` 和 `createTestRuntime` 是 `createTestBackend` 的别名。在仓库根目录运行 `bun run --filter @vultro/test test`。如需验证浏览器和网络协议，使用 [Demo 的 E2E 测试](../../plays/demo/README.zh-CN.md)。
