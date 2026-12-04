---
title: 函数与 ctx
description: query、mutation、action 的写法，以及 ctx.db / auth / storage / scheduler / runQuery 等能力。
---

业务函数继续使用 Convex 的构建器：

```ts
import { query, mutation, action, internalMutation } from "./_generated/server";
import { v } from "convex/values";

export const list = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("messages").collect();
  },
});

export const send = mutation({
  args: { body: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.insert("messages", { body: args.body });
  },
});
```

`convex/_generated/server` 由 `vultro codegen` 生成，内部把 `query` / `mutation`
/ `action` 指向 `@vultro/core` 的构建器，但类型仍然是官方的
`QueryBuilder` / `MutationBuilder` / `ActionBuilder`。

## 三种函数

| 类型       | 能做什么                                            | 不能做什么           |
| ---------- | --------------------------------------------------- | -------------------- |
| `query`    | 读数据库、调用 `ctx.runQuery`                       | 写数据库、发网络请求 |
| `mutation` | 读写数据库、调度任务、写文件元数据                  | 发外部网络请求       |
| `action`   | 发网络请求、调用 `ctx.runQuery` / `ctx.runMutation` | 直接读写 `ctx.db`    |

action 不持有事务；它通过 `ctx.runMutation` 把写操作送回事务里：

```ts
export const fetchAndSave = action({
  args: { url: v.string() },
  handler: async (ctx, args) => {
    const response = await fetch(args.url);
    const body = await response.text();
    await ctx.runMutation(internal.messages.insertBody, { body });
  },
});
```

## ctx 能力

- `ctx.db`：查询与写入（query / mutation）；
- `ctx.auth.getUserIdentity()`：验签后的身份，未登录返回 `null`；
- `ctx.storage`：文件上传地址、元数据、内容读取；
- `ctx.scheduler`：`runAfter` / `runAt` / `cancel`；
- `ctx.runQuery` / `ctx.runMutation` / `ctx.runAction`：组合其他函数；
- `ctx.vectorSearch`：向量检索。

## internal 函数

`internalQuery` / `internalMutation` / `internalAction` 只能被服务端调用，
普通客户端调用会返回错误。测试后端受信，可以直接调用 internal 函数。

## 参数校验

`args` 使用 `convex/values` 的校验器。参数不合法时，错误会按 Convex 的错误格式
返回给客户端，而不是抛一个未捕获异常。

```ts
export const rename = mutation({
  args: {
    id: v.id("todos"),
    text: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { text: args.text });
  },
});
```

## 错误与日志

- mutation 抛错会回滚整个事务；
- action 抛错不会回滚它已经完成的 `runMutation`（每次调用是独立事务）；
- `console.*` 会进入执行日志，可在官方 dashboard 的 Logs 页看到；
- 执行日志同时统计调用次数、错误、耗时与读写文档数，供 `/api/usage` 使用。
