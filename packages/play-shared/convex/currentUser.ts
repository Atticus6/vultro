import { getAuthUserId } from "@convex-dev/auth/server";
import { components } from "./_generated/api";
import { query } from "./_generated/server";

/**
 * 当前登录用户（含用户名）。
 *
 * `getAuthUserId()` 会把 access token 的 subject（session id）换成 app 的
 * `users` 行 id；session 被登出 / 撤销后立即返回 null，即使 token 本身
 * 还没过期。用户名存在 `authUsername` 组件里，这里再查一次。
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
