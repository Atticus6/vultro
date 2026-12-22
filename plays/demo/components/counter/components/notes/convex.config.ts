import { defineComponent } from "convex/server";

/**
 * Sub-component of Counter: demonstrates a nested component (`counter.notes`).
 *
 * The sub-component owns a separate `notes` table plus its own storage /
 * scheduler / cron namespaces; the runtime path is generated automatically from
 * the parent component's `convex.config.ts`.
 */
export default defineComponent("notes");
