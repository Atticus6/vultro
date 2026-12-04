---
title: 文档存储与查询
description: ctx.db 的插入、读取、更新、删除、分页，以及事务边界与文档 ID。
---

`ctx.db` 是 Convex 风格的文档存储。底层是 SQLite / D1 / Postgres / MySQL 上的
`_vultro_documents` 表，但业务代码只看到文档对象。

## 基本操作

```ts
const id = await ctx.db.insert("todos", {
  text: "写文档",
  completed: false,
});

const todo = await ctx.db.get(id);

await ctx.db.patch(id, { completed: true });

await ctx.db.replace(id, {
  text: "写文档",
  completed: true,
});

await ctx.db.delete(id);
```

- `patch` 只更新传入的字段；
- `replace` 用新文档完全替换旧文档；
- `delete` 删除不存在的文档会报错。

## 查询构建器

```ts
const first = await ctx.db.query("todos").first();
const all = await ctx.db.query("todos").collect();
const limited = await ctx.db.query("todos").take(10);
const count = await ctx.db.query("todos").count();
```

排序与索引：

```ts
const page = await ctx.db
  .query("todos")
  .withIndex("by_user", (q) => q.eq("userId", userId))
  .order("desc")
  .take(20);
```

## 分页

大结果集不要用 `collect()`。使用分页游标：

```ts
const result = await ctx.db
  .query("messages")
  .withIndex("by_channel", (q) => q.eq("channel", channel))
  .paginate({ cursor, numItems: 50 });
```

返回值包含 `page`、`isDone` 与 `continueCursor`；把 `continueCursor` 原样传给
下一页请求即可。

## 文档 ID

`v.id("table")` 对应 Convex 兼容的文档 ID。ID 在插入时生成，包含表名与随机
部分；客户端可以把它当字符串传递，但服务端会校验它属于正确的表。

## 事务边界

- 每个 mutation 在事务 overlay 中执行，成功才提交，抛错整体回滚；
- 一个 mutation 里的多次 `insert` / `patch` / `delete` 属于同一个提交；
- `ctx.scheduler` 调用在提交后才真正入队，回滚时不会留下半个任务；
- action 不持有事务，`ctx.runMutation` 每次都是独立事务。

## 写入顺序与版本

每次提交分配递增版本号。文档变更会记录到历史表，供官方 dashboard 的 History 页
和 Deployment 快照使用。提交后，`setCommitListener()` 通知同步层重新执行订阅。
