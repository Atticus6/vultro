/** 使用官方 Convex Auth 提供会话管理和用户名密码认证。 */
import { setupUsernamePassword } from "@convex-dev/auth/methods/username-password/server";
import { setupConvexAuth } from "@convex-dev/auth/server";
import { components, internal } from "./_generated/api";

const auth = setupConvexAuth({ component: components.auth });

/** 官方前端 Provider 用这三个函数维护会话。 */
export const { signOut, refreshSession, isAuthenticated } = auth;

/** 用户名和密码由官方组件处理；应用只负责创建 users 文档。 */
export const {
  signUpWithUsernamePassword,
  signInWithUsernamePassword,
  changePassword,
} = setupUsernamePassword(auth, {
  component: components.authPassword,
  usernameComponent: components.authUsername,
}).attachUserCallbacks({ createUser: internal.users.createUser });
