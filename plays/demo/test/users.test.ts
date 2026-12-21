/** 验证官方 Auth 回调创建用户，以及当前会话只能解析自己的用户。 */
import { expect, test } from "bun:test";
import { api, internal } from "../convex/_generated/api";
import {
  authBackend,
  authenticatedRequest,
  session,
  signUp,
} from "./auth-backend";

test("匿名查询返回 null，两个已验证会话各自读取对应的用户", async () => {
  await using t = await authBackend();
  expect(await t.query(api.users.me)).toBeNull();
  const first = await signUp(t);
  const second = await signUp(t);
  expect(second.userId).not.toBe(first.userId);
  expect(
    await (await session(t, first.accessToken)).query(api.users.me),
  ).toMatchObject({ _id: first.userId });
  expect(
    await (await session(t, second.accessToken)).query(api.users.me),
  ).toMatchObject({ _id: second.userId });
  const response = await authenticatedRequest(
    t,
    "query",
    "users:me",
    second.accessToken,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    status: "success",
    value: { _id: second.userId },
  });
});

test("内部用户创建回调拒绝非法方法和资料", async () => {
  await using t = await authBackend();
  await expect(
    t.mutation(internal.users.createUser, {
      method: { name: "unsupported", profile: {} },
    }),
  ).rejects.toThrow("ArgumentValidationError");
  await expect(
    t.mutation(internal.users.createUser, {
      method: {
        name: "usernamePassword",
        profile: { email: "x@example.test" },
      },
    }),
  ).rejects.toThrow("ArgumentValidationError");
  expect(await t.run((ctx) => ctx.db.query("users").collect())).toEqual([]);
});
