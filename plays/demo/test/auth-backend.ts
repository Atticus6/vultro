/** Auth 测试使用官方组件、真实签名和隔离的内存会话。 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { api } from "../convex/_generated/api";
import { demoBackend } from "./backend";

export type AuthBackend = Awaited<ReturnType<typeof authBackend>>;

/** 官方组件需要部署 URL 与签名密钥，测试只生成临时密钥。 */
export function authBackend() {
  const url = "https://demo.example.test/convex";
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  return demoBackend({
    convexAuth: {
      url,
      privateKey: privateKey
        .export({ format: "pem", type: "pkcs8" })
        .toString(),
    },
    initialEnvVars: [{ name: "CONVEX_CLOUD_URL", value: url }],
  });
}

/** 每个注册用例使用自己的用户名和密码，避免碰到共享登录限流。 */
export function credentials() {
  return {
    username: `demo_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    password: `Test-only!${randomUUID()}`,
  };
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  userId: string;
}

/** 通过官方组件注册用户，返回真实会话令牌。 */
export async function signUp(
  t: AuthBackend,
  account = credentials(),
): Promise<Tokens> {
  const result = await t.mutation<
    | { status: "complete"; tokens: Tokens }
    | { status: "error"; userError: { error: string } }
  >(api.auth.signUpWithUsernamePassword, account);
  if (result.status !== "complete")
    throw new Error(`Registration failed: ${result.userError.error}`);
  return result.tokens;
}

/** 在真实 HTTP handler 入口验证由官方组件签发的会话令牌。 */
export function authenticatedRequest(
  t: AuthBackend,
  kind: "query" | "mutation",
  path: string,
  token: string,
  args = {},
  componentPath?: string,
) {
  return t.fetch(
    new Request(`http://localhost/convex/api/${kind}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ path, args, componentPath }),
    }),
  );
}

/** 解析会话为测试身份，便于通过包的 withIdentity 调用其他 Convex 函数。 */
export async function session(t: AuthBackend, token: string) {
  const identity = await t.runtime.convexAuth?.verify(token);
  if (!identity) throw new Error("Expected a valid test session");
  return t.withIdentity(identity);
}
