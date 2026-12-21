/** Demo 用户由 Convex Auth 的注册回调创建。 */
import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { components } from "./_generated/api";
import { internalMutation, query } from "./_generated/server";

/** 官方用户名密码注册方法回调；用户名索引由 Auth Username 组件维护。 */
export const createUser = internalMutation({
  args: {
    method: v.object({
      name: v.literal("usernamePassword"),
      profile: v.object({}),
    }),
  },
  returns: v.id("users"),
  handler: (ctx) => ctx.db.insert("users", {}),
});

/** 从认证会话解析当前应用用户，匿名调用返回 null。 */
export const me = query({
  args: {},
  handler: async (ctx) => {
    const id = await getAuthUserId(ctx, components.auth);
    return id ? await ctx.db.get(id) : null;
  },
});
