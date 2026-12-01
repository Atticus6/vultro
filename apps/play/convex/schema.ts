import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * 应用 schema。
 *
 * 与 Convex 一样，schema 定义表结构、文档校验规则和索引；运行时会在
 * Durable Object 启动时读取它并完成建表 / 索引补建。
 */
export default defineSchema({
  messages: defineTable({
    body: v.string(),
    author: v.optional(v.string()),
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
});
