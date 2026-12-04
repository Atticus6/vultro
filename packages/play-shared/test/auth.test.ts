import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  componentsManifestPath,
  createTestBackend,
  loadComponentsFromManifest,
  type TestBackend,
} from "@vultro/test";
import * as auth from "../convex/auth";
import * as currentUser from "../convex/currentUser";
import schema from "../convex/schema";
import * as users from "../convex/users";

/**
 * 官方 `@convex-dev/auth`（v2）集成测试。
 *
 * 使用真实组件模块（codegen 生成的 `components.ts`），不 mock 组件内部：
 * - `auth` 管会话与 access token；
 * - `authPassword` 做 Argon2id 哈希 / 校验（内部带 rate-limiter）；
 * - `authUsername` 维护用户名到用户 id 的映射。
 *
 * access token 由 Vultro 的 `ctx.auth.signJwt()` 签发，测试通过
 * `runtime.authenticate()` 走真实验签，再注入身份执行受保护查询。
 */

// Convex Auth 组件直接读 process.env.CONVEX_CLOUD_URL；测试后端没有生成入口，
// 这里显式设置（与 createTestBackend 默认的 cloudUrl 一致）。
process.env.CONVEX_CLOUD_URL = "http://localhost";

const PASSWORD = "correct horse battery staple";

async function setup(): Promise<TestBackend> {
  const runtimeComponents = await loadComponentsFromManifest(
    join(import.meta.dir, "../convex"),
  );
  return createTestBackend({
    modules: {
      "schema.ts": schema,
      "auth.ts": auth,
      "users.ts": users,
      "currentUser.ts": currentUser,
    },
    components: {
      auth: runtimeComponents.auth,
      authPassword: runtimeComponents.authPassword,
      authUsername: runtimeComponents.authUsername,
    } as never,
  });
}

type SignInResult = {
  status: "complete" | "error";
  tokens?: { accessToken: string; refreshToken: string; userId: string };
  userError?: { error: string; minimumLength?: number };
};

async function signUp(
  t: TestBackend,
  username: string,
  password = PASSWORD,
): Promise<SignInResult> {
  return await t.mutation<SignInResult>("auth:signUpWithUsernamePassword", {
    username,
    password,
  });
}

async function signIn(
  t: TestBackend,
  username: string,
  password = PASSWORD,
): Promise<SignInResult> {
  return await t.mutation<SignInResult>("auth:signInWithUsernamePassword", {
    username,
    password,
  });
}

/** 注册并返回可用的身份视图。 */
async function signUpAndAuthenticate(
  t: TestBackend,
  username: string,
): Promise<{ tokens: NonNullable<SignInResult["tokens"]>; withIdentity: TestBackend }> {
  const result = await signUp(t, username);
  expect(result.status).toBe("complete");
  const tokens = result.tokens!;
  const identity = await t.runtime.authenticate(tokens.accessToken);
  expect(identity).not.toBeNull();
  return { tokens, withIdentity: t.withIdentity(identity! as any) };
}

afterEach(() => {
  // 每个 test 自己 close；这里只做兜底，避免异常路径泄漏内存数据库。
});

describe("Convex Auth：用户名 + 密码", () => {
  test("注册成功后签发可验签的 access token，并创建 users 行", async () => {
    const t = await setup();
    try {
      const { tokens, withIdentity } = await signUpAndAuthenticate(t, "alice");

      expect(tokens.userId).toBeString();
      expect(tokens.refreshToken).toBeString();

      // currentUser 通过 session → userId → username 组件解析。
      const current = await withIdentity.query<{
        id: string;
        username: string;
      } | null>("currentUser:loggedInUser");
      expect(current).toEqual({ id: tokens.userId, username: "alice" });

      // 用户行真实存在，且密码不会以明文保存。
      const user = await t.run(async (ctx) => ctx.db.get("users", tokens.userId));
      expect(user).not.toBeNull();

      const rows = t.db
        .query<{ data: string }, []>("SELECT data FROM _vultro_documents")
        .all();
      const stored = rows.map((row) => row.data).join("\n");
      expect(stored).not.toContain(PASSWORD);
      expect(stored).toContain("$argon2id$");
    } finally {
      await t.close();
    }
  });

  test("未登录用户看不到 currentUser", async () => {
    const t = await setup();
    try {
      expect(await t.query("currentUser:loggedInUser")).toBeNull();
      expect(await t.query("auth:isAuthenticated")).toBe(false);
    } finally {
      await t.close();
    }
  });

  test("重复用户名注册返回 USERNAME_TAKEN", async () => {
    const t = await setup();
    try {
      await signUp(t, "bob");
      const second = await signUp(t, "bob");
      expect(second.status).toBe("error");
      expect(second.userError?.error).toBe("USERNAME_TAKEN");
    } finally {
      await t.close();
    }
  });

  test("密码过短时返回 PASSWORD_TOO_SHORT 和最小长度", async () => {
    const t = await setup();
    try {
      const result = await signUp(t, "shorty", "123456789");
      expect(result.status).toBe("error");
      expect(result.userError?.error).toBe("PASSWORD_TOO_SHORT");
      expect(result.userError?.minimumLength).toBe(10);
    } finally {
      await t.close();
    }
  });

  test("正确密码可以登录，错误密码和未知用户返回对应错误", async () => {
    const t = await setup();
    try {
      await signUp(t, "carol");

      const ok = await signIn(t, "carol");
      expect(ok.status).toBe("complete");
      expect(ok.tokens?.userId).toBeString();

      const wrongPassword = await signIn(t, "carol", "not the right password");
      expect(wrongPassword.status).toBe("error");
      expect(wrongPassword.userError?.error).toBe("INVALID_CREDENTIALS");

      const unknown = await signIn(t, "nobody");
      expect(unknown.status).toBe("error");
      expect(unknown.userError?.error).toBe("USER_NOT_FOUND");
    } finally {
      await t.close();
    }
  });

  test("isAuthenticated 依赖 session 存活：登出后立即变为 false", async () => {
    const t = await setup();
    try {
      const { tokens, withIdentity } = await signUpAndAuthenticate(t, "dave");
      expect(await withIdentity.query("auth:isAuthenticated")).toBe(true);

      await t.mutation("auth:signOut", { refreshToken: tokens.refreshToken });

      // access token 本身仍然能让 runtime 验签，但 session 已删除，
      // isAuthenticated / currentUser 都会重新读取 session 后返回空。
      expect(await withIdentity.query("auth:isAuthenticated")).toBe(false);
      expect(await withIdentity.query("currentUser:loggedInUser")).toBeNull();
    } finally {
      await t.close();
    }
  });

  test("refreshSession 轮换 refresh token，未知 token 返回 noSession", async () => {
    const t = await setup();
    try {
      const { tokens } = await signUpAndAuthenticate(t, "erin");

      const rotated = await t.mutation<{
        kind: "rotated" | "noSession";
        tokens?: { accessToken: string; refreshToken: string; userId: string };
      }>("auth:refreshSession", { refreshToken: tokens.refreshToken });

      expect(rotated.kind).toBe("rotated");
      expect(rotated.tokens?.refreshToken).not.toBe(tokens.refreshToken);
      expect(rotated.tokens?.userId).toBe(tokens.userId);

      // 新 access token 同样可以验签。
      const identity = await t.runtime.authenticate(rotated.tokens!.accessToken);
      expect(identity).not.toBeNull();
      expect(await t.withIdentity(identity! as any).query("auth:isAuthenticated")).toBe(
        true,
      );

      const unknown = await t.mutation<{ kind: string }>("auth:refreshSession", {
        refreshToken: "not-a-real-token",
      });
      expect(unknown.kind).toBe("noSession");
    } finally {
      await t.close();
    }
  });

  test("伪造的身份（不存在的 session）不能通过受保护查询", async () => {
    const t = await setup();
    try {
      // 直接用测试身份注入，绕过签名；getAuthUserId 会去查 session，
      // 查不到就必须返回 null，而不是信任 subject。
      const forged = t.withIdentity({
        subject: "0sessiondoesnotexist",
        issuer: "http://localhost/components/auth",
      });
      expect(await forged.query("currentUser:loggedInUser")).toBeNull();
      expect(await forged.query("auth:isAuthenticated")).toBe(false);
    } finally {
      await t.close();
    }
  });

  test("JWKS 只暴露 ES256 公钥，不包含私钥字段", async () => {
    const t = await setup();
    try {
      const jwks = await t.runtime.deploymentJwks();
      expect(jwks.keys).toHaveLength(1);
      const key = jwks.keys[0] as JsonWebKey & { kid?: string; alg?: string };
      expect(key.kty).toBe("EC");
      expect(key.crv).toBe("P-256");
      expect(key.alg).toBe("ES256");
      expect(key.kid).toBeString();
      expect((key as { d?: string }).d).toBeUndefined();
      expect(key.x).toBeString();
      expect(key.y).toBeString();
    } finally {
      await t.close();
    }
  });
});
