import { v } from "convex/values";
import { api } from "./_generated/api";
import { cronJobs } from "convex/server";

/**
 * Periodic job example.
 *
 * `cronJobs()` matches the official Convex API; Vultro syncs these declarations
 * into `_vultro_crons` when the runtime starts, and a Durable Object alarm runs
 * them when due.
 *
 * This one clears completed todos every day at 00:00 UTC; the dashboard's
 * "Scheduled jobs" page shows the next and previous run times.
 */
const crons = cronJobs();

crons.daily(
  "clear completed todos",
  { hourUTC: 0, minuteUTC: 0 },
  api.todos.clearCompleted,
);

export default crons;
