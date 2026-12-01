import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/** Counter component 拥有独立的 items 表。 */
export default defineSchema({
  items: defineTable({ text: v.string() }),
});
