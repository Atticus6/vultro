# @vultro/test

`@vultro/core` 的内存测试后端，API 设计参考 `@concavejs/test` 的
`createTestConcave`，但**不依赖任何 `@concavejs/*` 包**。

- 使用 `bun:sqlite` 内存数据库；
- 直接运行生产代码里的 `Runtime`、事务、查询引擎和 schema 校验；
- 不需要启动 server / workerd / Cloudflare；
- 适合 `bun test`、TDD 和函数级单元测试。

## 快速开始

```ts
import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import { api } from "../convex/_generated/api";
import * as messages from "../convex/messages";
import schema from "../convex/schema";

describe("messages", () => {
  test("send and list", async () => {
    const t = createTestBackend({
      modules: {
        "messages.ts": messages,
        "schema.ts": schema,
      },
    });

    try {
      await t.mutation(api.messages.send, { body: "hi" });
      expect(await t.query(api.messages.list)).toHaveLength(1);
    } finally {
      await t.close();
    }
  });
});
```

## API

### `createTestBackend(options)`

```ts
const t = createTestBackend({
  modules: Record<string, unknown>;
  schema?: unknown;
  identity?: TestIdentity;
  onCommit?: (version: number) => void;
});
```

- `modules`：与生产一致，key 可以是 `"messages.ts"`、`"../convex/messages.ts"`
  或 `"messages"`；
- `schema`：可选；不传时会自动从模块中查找 `schema.ts` / `schema`；
- `identity`：默认测试身份；
- `onCommit`：每次提交后的回调，用于断言版本号。

### 运行函数

```ts
await t.query(api.messages.list);
await t.mutation("messages:send", { body: "string path works too" });
await t.action(api.emails.send, { to: "ada@example.com" });
```

测试调用者受信，可以直接调用 `internalQuery` / `internalMutation` /
`internalAction`。

### `t.run(handler)`

在真实写事务里执行任意 handler：

```ts
const id = await t.run(async (ctx) => {
  return ctx.db.insert("messages", { body: "seeded" });
});
```

正常返回会提交；抛错会回滚整个事务。

### `t.withIdentity(identity)`

返回同一后端、不同身份的视图：

```ts
const asAda = t.withIdentity({ subject: "ada", email: "ada@example.com" });
const identity = await asAda.query(api.users.me);
```

缺省字段会自动补全：

- `issuer`：`https://vultro-test.example`
- `subject`：`test-user-N`
- `tokenIdentifier`：`${issuer}|${subject}`

### `t.close()`

关闭内存数据库；每个测试结束都应调用，可重复调用。

### 高级访问

- `t.runtime`：底层 `Runtime`；
- `t.db`：底层 `bun:sqlite` Database。

普通测试优先使用 `query` / `mutation` / `action` / `run` / `withIdentity`。

## 限制

当前 `@vultro/core` 尚未实现以下能力，因此测试包也不提供：

- `ctx.scheduler`（计划任务）
- `ctx.storage`（文件存储）
- `httpRouter` / `httpAction` 的路由层

HTTP + WebSocket 的完整链路请使用 `apps/play/scripts/e2e.ts` 里的官方
Convex 客户端 E2E。

## 为什么不是 `@concavejs/test`

本项目要求 **0 依赖 `@concavejs/*`**。`@vultro/test` 复用我们自己的
`@vultro/core`，因此测试覆盖的是实际会部署的代码路径，而不是另一个模拟实现。
