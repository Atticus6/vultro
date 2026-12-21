/** 接受当前 Convex 部署为 Auth 组件签发的访问令牌。 */
import { convexAuthProvider } from "@convex-dev/auth/server";
import type { AuthConfig } from "convex/server";

export default { providers: [convexAuthProvider()] } satisfies AuthConfig;
