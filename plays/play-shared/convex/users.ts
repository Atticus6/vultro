import { v } from "convex/values";
import { internalMutation } from "./_generated/server";

/**
 * Convex Auth 的「创建用户」回调。
 *
 * `setupUsernamePassword(...).attachUserCallbacks()` 在第一次看到某个账号时
 * 调用这里的 mutation，要求返回新建的 `users` 行 id。真实应用可以在这里
 * 写入昵称、头像等初始资料；示例保持空行，让测试聚焦认证流程本身。
 *
 * 注意：该函数是 `internalMutation`，客户端不能直接调用；只有认证组件
 * 通过函数句柄（`createFunctionHandle`）间接执行。
 */
export const createUser = internalMutation({
  args: {
    /**
     * 登录方式元数据。`name` 固定为 `"usernamePassword"`，`profile` 是该
     * 方式提供的资料（username + password 没有额外资料，因此是空对象）。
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
