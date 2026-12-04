---
title: Schema 与索引
description: defineSchema / defineTable、字段校验、普通索引、搜索索引与向量索引。
---

`convex/schema.ts` 的默认导出会交给运行时。写入前会执行 schema 校验，索引在
每次提交后同步维护。

```ts
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    body: v.string(),
    author: v.string(),
    channel: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_channel", ["channel", "createdAt"])
    .index("by_author", ["author"]),
});
```

## 常用校验器

- `v.string()` / `v.number()` / `v.boolean()`；
- `v.optional(...)` / `v.union(...)` / `v.literal(...)`；
- `v.array(...)` / `v.object({ ... })`；
- `v.id("table")`：文档 ID；
- `v.any()`：跳过深层校验，谨慎使用。

## 索引

`.index(name, fields)` 声明普通索引。查询时用 `withIndex`：

```ts
const recent = await ctx.db
  .query("messages")
  .withIndex("by_channel", (q) => q.eq("channel", "general"))
  .order("desc")
  .take(20);
```

索引字段顺序很重要：等值条件放在前面，范围 / 排序字段放在后面。缺少索引的
查询仍可执行，但会扫描全表；生产环境应显式声明并验证。

## 全文搜索

```ts
messages: defineTable({
  body: v.string(),
  channel: v.string(),
}).searchIndex("search_body", {
  searchField: "body",
  filterFields: ["channel"],
}),
```

查询：

```ts
const hits = await ctx.db
  .query("messages")
  .withSearchIndex("search_body", (q) =>
    q.search("body", "hello").eq("channel", "general"),
  )
  .take(10);
```

搜索索引使用 token 前缀匹配，并维护持久化倒排表；它不等于完整的自然语言搜索
引擎，复杂的相关性排序应交给外部服务。

## 向量索引

```ts
posts: defineTable({
  title: v.string(),
  embedding: v.array(v.float64()),
}).vectorIndex("by_embedding", {
  vectorField: "embedding",
  dimensions: 1536,
  filterFields: ["title"],
}),
```

查询：

```ts
const results = await ctx.vectorSearch("posts", "by_embedding", {
  vector: await embed(query),
  limit: 10,
  filter: (q) => q.eq("title", "Hello"),
});
```

本地实现使用 cosine similarity。Cloudflare 可以配置 Vectorize 外部后端，适合
更大规模的索引。

## 修改 schema

新增可选字段通常可以直接上线；删除或改名字段需要先迁移数据。`vultro check`
会检查 schema、索引字段和生成文件是否一致；快照恢复也会按当前 schema 校验，
不会把不符合结构的旧数据静默写进去。
