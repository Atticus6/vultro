import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/** 子组件自己的表；物理名是 `counter/notes/notes`。 */
export default defineSchema({
  notes: defineTable({ body: v.string() }),
});
