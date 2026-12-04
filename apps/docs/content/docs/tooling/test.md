---
title: 测试后端
description: "@vultro/test 的 createTestBackend、身份注入、真实事务与测试规范。"
---

`@vultro/test` 在内存 SQLite 上直接运行生产 `Runtime`、事务、查询引擎与 schema
校验，不启动 server。

## 基本用法

```ts
import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import { api } from "../convex/_generated/api";
import * as messages from "../convex/messages";
import schema from "../convex/schema";

describe("messages", () => {
  test("send and list", async () => {
    const t = createTestBackend({
      modules: { "messages.ts": messages, "schema.ts": schema },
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

### createTestBackend(options)

```ts
const t = createTestBackend({
  modules: Record<string, unknown>;
  schema?: unknown;
  components?: Record<string, unknown>;
  identity?: TestIdentity;
  onCommit?: (version: number) => void;
});
```

- `modules`：与生产一致，key 可以是 `"messages.ts"`、`"../convex/messages.ts"`
  或 `"messages"`；
- `schema`：不传时自动从模块里找 `schema.ts`；
- `components`：组件注册表；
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

### t.run(handler)

在真实写事务里执行任意 handler：

```ts
const id = await t.run(async (ctx) => {
  return ctx.db.insert("messages", { body: "seeded" });
});
```

正常返回会提交；抛错会回滚整个事务。

### t.withIdentity(identity)

返回同一后端、不同身份的视图：

```ts
const asAda = t.withIdentity({ subject: "ada", email: "ada@example.com" });
const identity = await asAda.query(api.users.me);
```

缺省字段会自动补全：`issuer` 为 `https://vultro-test.example`，`subject` 为
`test-user-N`，`tokenIdentifier` 为 `${issuer}|${subject}`。

### t.close()

关闭内存数据库；每个测试结束必须调用，可重复调用。

## 覆盖建议

每个业务逻辑至少覆盖：

1. 正常路径；
2. 空值 / 边界输入；
3. 未登录 / 无权限；
4. 参数校验失败；
5. 错误分支与事务回滚。

关键 CRUD、权限、索引、分页、internal 函数、并发限制与 Dashboard 写操作必须有
测试。修 bug 时先补一个能复现的测试，再修代码。

## 限制

- 不启动 HTTP / WebSocket server；
- 真实 Cloudflare 绑定、D1、R2、外部 SQL 需要各自集成测试；
- Postgres / MySQL 集成测试默认跳过，需要显式提供连接串：

```bash
VULTRO_TEST_POSTGRES_URL='postgresql://...' bun run test:postgres
VULTRO_TEST_MYSQL_URL='mysql://...' bun run test:mysql
```
