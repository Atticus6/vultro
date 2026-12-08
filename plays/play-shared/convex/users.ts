import { v } from "convex/values";
import { internalMutation } from "./_generated/server";

/**
 * Convex Auth's "create user" callback.
 *
 * `setupUsernamePassword(...).attachUserCallbacks()` calls this mutation the
 * first time it sees an account and expects the id of the new `users` row. A real
 * app could seed a nickname, avatar and so on here; the example inserts an empty
 * row so tests focus on the auth flow itself.
 *
 * Note: this is an `internalMutation`, so clients cannot call it directly; only
 * auth components run it indirectly through a function handle
 * (`createFunctionHandle`).
 */
export const createUser = internalMutation({
  args: {
    /**
     * Sign-in method metadata. `name` is always `"usernamePassword"` and
     * `profile` is the data that method provides (username + password
     * carries no extra profile, hence the empty object).
     */
    method: v.object({
      name: v.literal("usernamePassword"),
      profile: v.object({}),
    }),
  },
  returns: v.id("users"),
  handler: async (ctx) => {
    return await ctx.db.insert("users", {});
  },
});
