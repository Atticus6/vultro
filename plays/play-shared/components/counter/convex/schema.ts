import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/** The Counter component owns a separate items table. */
export default defineSchema({
  items: defineTable({ text: v.string() }),
});
