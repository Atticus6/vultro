import { defineSchema, defineTable } from "convex/server";
import { v } from "@vultro/core";

/**
 * 应用 schema。
 *
 * 与 Convex 一样，schema 定义表结构、文档校验规则和索引；运行时会在
 * Durable Object 启动时读取它并完成建表 / 索引补建。
 */
export default defineSchema({
  messages: defineTable({
    body: v.string().meta({
      title: "消息体",
      description: "消息正文；全文搜索索引 search_body 使用该字段。",
    }),
    author: v.optional(v.string()).meta({
      title: "发送者",
      description: "发送者名称，可选；也是 search_body 的过滤字段。",
    }),
  })
    .index("by_body", ["body"])
    .searchIndex("search_body", {
      searchField: "body",
      filterFields: ["author"],
    }),

  // 向量搜索示例表。
  documents: defineTable({
    text: v.string(),
    channel: v.string(),
    embedding: v.array(v.number()),
  }).vectorIndex("by_embedding", {
    vectorField: "embedding",
    dimensions: 32,
    filterFields: ["channel"],
  }),

  // React todo list 使用的表。
  // `by_createdAt` 让列表按创建时间稳定排序；默认 query 也支持
  // `by_creation_time` 虚拟索引。
  todos: defineTable({
    text: v.string(),
    completed: v.boolean(),
    createdAt: v.number(),
  }).index("by_createdAt", ["createdAt"]),

  // Convex Auth 的用户表。
  //
  // username 由 authUsername 组件保存，这里只存应用自己的资料；示例不写
  // 额外字段，但保留表让 `createUser` 返回真实的 `Id<"users">`。
  users: defineTable({}),

  // 文件管理示例。
  //
  // `ctx.storage` 只存字节和系统元数据（size / sha256 / contentType），
  // 业务字段（标题、描述）必须放在普通表里，再用 `storageId` 引用。
  // `size` / `contentType` 在这里冗余存一份：列表页不必为每个文件调用
  // `ctx.storage.getMetadata()`，省掉 N 次存储查询。
  files: defineTable({
    storageId: v.string(),
    title: v.string(),
    description: v.optional(v.string()),
    size: v.number(),
    contentType: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_createdAt", ["createdAt"])
    // 防止两条记录共用同一个 storageId：删除其中一条会连带删掉另一条的字节。
    .index("by_storageId", ["storageId"]),
});
