import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/** The sub-component's own table; its physical name is `counter/notes/notes`. */
export default defineSchema({
  notes: defineTable({ body: v.string() }),
});
