import { defineSchema, defineTable } from "convex/server";
import { v } from "@vultro/core";

/**
 * Application schema.
 *
 * As in Convex, the schema defines table shapes, document validation rules and
 * indexes; the runtime reads it when the Durable Object starts and creates or
 * backfills tables and indexes accordingly.
 */
export default defineSchema({
  messages: defineTable({
    body: v.string().meta({
      title: "Message body",
      description: "The message text; the search_body full-text index uses this field.",
    }),
    author: v.optional(v.string()).meta({
      title: "Author",
      description: "Optional author name; also a filter field of search_body.",
    }),
  })
    .index("by_body", ["body"])
    .searchIndex("search_body", {
      searchField: "body",
      filterFields: ["author"],
    }),

  // Table for the vector search example.
  documents: defineTable({
    text: v.string(),
    channel: v.string(),
    embedding: v.array(v.number()),
  }).vectorIndex("by_embedding", {
    vectorField: "embedding",
    dimensions: 32,
    filterFields: ["channel"],
  }),

  // Table used by the React todo list.
  // `by_createdAt` gives the list a stable chronological order; the default
  // query also supports the `by_creation_time` virtual index.
  todos: defineTable({
    text: v.string(),
    completed: v.boolean(),
    createdAt: v.number(),
  }).index("by_createdAt", ["createdAt"]),

  // User table for Convex Auth.
  //
  // The username is stored by the authUsername component; this table only holds
  // application profile data. The example adds no extra fields, but keeps the
  // table so `createUser` can return a real `Id<"users">`.
  users: defineTable({}),

  // File management example.
  //
  // `ctx.storage` only holds bytes and system metadata (size / sha256 /
  // contentType), so business fields (title, description) must live in a regular
  // table that references them by `storageId`. `size` / `contentType` are stored
  // redundantly here so the list page does not call `ctx.storage.getMetadata()`
  // for every file, saving N storage lookups.
  files: defineTable({
    storageId: v.string(),
    title: v.string(),
    description: v.optional(v.string()),
    size: v.number(),
    contentType: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_createdAt", ["createdAt"])
    // Prevent two records from sharing one storageId: deleting either would also
    // delete the other one's bytes.
    .index("by_storageId", ["storageId"]),
});
