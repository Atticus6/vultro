/** 官方 Dashboard 可以连接本地开发后端，但不能取得生产或远端的免密权限。 */
import { expect, test } from "bun:test";

import { isLocalDevRequest } from "../src/cloudflare/dev-access.ts";

const official = "https://dashboard-embedded.convex.dev";

test("只在回环开发请求中允许官方 Dashboard", () => {
  const url = "http://127.0.0.1:5173/convex/api/1.52.0/sync";
  const request = new Request(url, { headers: { origin: official } });
  expect(isLocalDevRequest(request, "127.0.0.1", true)).toBe(true);
  expect(isLocalDevRequest(request, "127.0.0.1", false)).toBe(false);
  expect(isLocalDevRequest(request, "192.0.2.10", true)).toBe(false);
  expect(
    isLocalDevRequest(
      new Request(url, {
        headers: {
          origin: official,
          "x-forwarded-for": "127.0.0.1, 192.0.2.10",
        },
      }),
      "127.0.0.1",
      true,
    ),
  ).toBe(false);
  expect(
    isLocalDevRequest(
      new Request(url, {
        headers: {
          origin: "https://dashboard-embedded.convex.dev.example.com",
        },
      }),
      "127.0.0.1",
      true,
    ),
  ).toBe(false);
});
