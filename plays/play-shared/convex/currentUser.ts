import { getAuthUserId } from "@convex-dev/auth/server";
import { components } from "./_generated/api";
import { query } from "./_generated/server";

/**
 * Currently signed-in user (including the username).
 *
 * `getAuthUserId()` maps the access token subject (session id) to the app's
 * `users` row id; it returns null as soon as the session is signed out or
 * revoked, even if the token itself has not expired. The username lives in the
 * `authUsername` component and is looked up separately here.
 */
export const loggedInUser = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (userId === null) return null;
    const user = await ctx.db.get("users", userId);
    if (user === null) return null;
    const username = await ctx.runQuery(components.authUsername.public.getUsername, {
      userId,
    });
    return { id: user._id, username };
  },
});
