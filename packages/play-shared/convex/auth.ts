import { setupConvexAuth } from "@convex-dev/auth/server";
import { setupUsernamePassword } from "@convex-dev/auth/methods/username-password/server";
import { components, internal } from "./_generated/api";

/**
 * ============================================================================
 * Convex Auth（用户名 + 密码）
 * ============================================================================
 *
 * 官方 `@convex-dev/auth` 的组件全部在 `convex.config.ts` 里 mount：
 *
 * - `auth`：会话 / refresh token，签发 access token；
 * - `authPassword`：Argon2id 密码哈希与校验（内部还 mount 了 rate-limiter）；
 * - `authUsername`：用户名 → app 用户 id 的唯一映射。
 *
 * 这个文件只暴露客户端需要的公开函数：
 *
 * - `signOut` / `refreshSession` / `isAuthenticated`：`ConvexAuthProvider`
 *   用它维护登录态；
 * - `signUpWithUsernamePassword` / `signInWithUsernamePassword`：注册与登录；
 * - `changePassword`：登录后修改密码（示例 UI 暂未使用，但保留导出方便
 *   后续接入设置页）。
 *
 * access token 由 deployment 自己的密钥签发（`ctx.auth.signJwt()`），
 * 公钥在 `<deploymentUrl>/.well-known/jwks.json`，客户端不需要任何外部
 * 认证服务或密钥配置。
 */
const auth = setupConvexAuth({ component: components.auth });

export const { signOut, refreshSession, isAuthenticated } = auth;

export const { signUpWithUsernamePassword, signInWithUsernamePassword, changePassword } =
  setupUsernamePassword(auth, {
    component: components.authPassword,
    usernameComponent: components.authUsername,
  }).attachUserCallbacks({
    // 新账号第一次登录时创建 `users` 行；返回的 id 必须属于 `users` 表。
    createUser: internal.users.createUser,
  });
