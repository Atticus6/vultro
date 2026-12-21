/** 验证官方 Auth 配置、用户凭据与会话生命周期。 */
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { api } from "../convex/_generated/api";
import {
  authBackend,
  authenticatedRequest,
  credentials,
  session,
  signUp,
  type Tokens,
} from "./auth-backend";

test("Auth 配置使用当前部署的发行方和 JWKS；HTTP 只公开公钥", async () => {
  await using t = await authBackend();
  const { default: config } = await import("../convex/auth.config");
  const cloudUrl = "https://demo.example.test/convex";
  expect(config.providers).toEqual([
    {
      type: "customJwt",
      applicationID: "convex-auth",
      algorithm: "ES256",
      issuer: `${cloudUrl}/components/auth`,
      jwks: `${cloudUrl}/.well-known/jwks.json`,
    },
  ]);
  const jwks = await t.fetch(
    new Request("http://localhost/convex/.well-known/jwks.json"),
  );
  expect(jwks.status).toBe(200);
  const { keys } = (await jwks.json()) as { keys: Record<string, unknown>[] };
  expect(keys).toMatchObject([
    { kty: "EC", crv: "P-256", alg: "ES256", kid: expect.any(String) },
  ]);
  expect(keys[0]).not.toHaveProperty("d");
});

test("仅允许有效且未注册的用户名，正确密码登录到同一账号", async () => {
  await using t = await authBackend();
  const account = credentials();
  expect(
    await t.mutation(api.auth.signUpWithUsernamePassword, {
      ...account,
      username: "",
    }),
  ).toMatchObject({ status: "error" });
  const registered = await signUp(t, account);
  expect(
    await t.mutation(api.auth.signUpWithUsernamePassword, account),
  ).toMatchObject({
    status: "error",
    userError: { error: "USERNAME_TAKEN" },
  });
  expect(
    await t.mutation(api.auth.signInWithUsernamePassword, {
      ...account,
      password: `${account.password}-wrong`,
    }),
  ).toMatchObject({
    status: "error",
    userError: { error: "INVALID_CREDENTIALS" },
  });
  expect(
    await t.mutation(api.auth.signInWithUsernamePassword, account),
  ).toMatchObject({
    status: "complete",
    tokens: { userId: registered.userId },
  });
});

test("刷新令牌旋转，退出后撤销会话且不能再次刷新", async () => {
  await using t = await authBackend();
  const original = await signUp(t);
  expect(await t.query(api.auth.isAuthenticated)).toBe(false);
  expect(
    await (
      await session(t, original.accessToken)
    ).query(api.auth.isAuthenticated),
  ).toBe(true);
  expect(
    await t.mutation(api.auth.refreshSession, {
      refreshToken: "unknown-token",
    }),
  ).toEqual({ kind: "noSession" });
  const refreshed = await t.mutation<{ kind: string; tokens: Tokens }>(
    api.auth.refreshSession,
    { refreshToken: original.refreshToken },
  );
  expect(refreshed.kind).toBe("rotated");
  expect(refreshed.tokens.refreshToken).not.toBe(original.refreshToken);
  const current = await session(t, refreshed.tokens.accessToken);
  expect(await current.query(api.auth.isAuthenticated)).toBe(true);
  expect(
    await t.mutation(api.auth.signOut, {
      refreshToken: refreshed.tokens.refreshToken,
    }),
  ).toBeNull();
  expect(await current.query(api.auth.isAuthenticated)).toBe(false);
  expect(
    await t.mutation(api.auth.refreshSession, {
      refreshToken: refreshed.tokens.refreshToken,
    }),
  ).toEqual({ kind: "noSession" });
});

test("修改密码要求登录和正确旧密码，更改后仅新密码可登录", async () => {
  await using t = await authBackend();
  const account = credentials();
  const tokens = await signUp(t, account);
  const current = await session(t, tokens.accessToken);
  const args = {
    currentPassword: account.password,
    newPassword: `New-test-only!${randomUUID()}`,
  };
  expect(await t.mutation(api.auth.changePassword, args)).toMatchObject({
    success: false,
    userError: { error: "NOT_LOGGED_IN" },
  });
  expect(
    await current.mutation(api.auth.changePassword, {
      ...args,
      currentPassword: `${account.password}-wrong`,
    }),
  ).toMatchObject({
    success: false,
    userError: { error: "INVALID_CREDENTIALS" },
  });
  expect(await current.mutation(api.auth.changePassword, args)).toMatchObject({
    success: true,
  });
  expect(
    await t.mutation(api.auth.signInWithUsernamePassword, account),
  ).toMatchObject({
    status: "error",
  });
  expect(
    await t.mutation(api.auth.signInWithUsernamePassword, {
      ...account,
      password: args.newPassword,
    }),
  ).toMatchObject({ status: "complete", tokens: { userId: tokens.userId } });
});

test("HTTP 拒绝无效 token 与普通用户直接访问认证组件", async () => {
  await using t = await authBackend();
  const tokens = await signUp(t);
  expect(
    (await authenticatedRequest(t, "query", "users:me", "invalid-token"))
      .status,
  ).toBe(401);
  expect(
    (
      await authenticatedRequest(
        t,
        "mutation",
        "public:createSession",
        tokens.accessToken,
        {},
        "auth",
      )
    ).status,
  ).toBe(403);
});
