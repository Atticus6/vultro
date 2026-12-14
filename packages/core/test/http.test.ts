/**
 * HTTP API 测试：官方客户端的请求 / 响应格式、错误码、文件上传下载。
 */

import { describe, expect, test } from "bun:test";

import { createHttpHandler } from "../src/http.ts";
import { convexToJson, jsonToConvex } from "../src/values.ts";
import { createTestEngine } from "./helpers.ts";

describe("http api", () => {
  test("mutation / query 往返", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      const mutation = await handler(
        new Request("http://localhost/api/mutation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: "messages:send",
            args: [convexToJson({ room: "general", author: "a", body: "hi" })],
            format: "convex_encoded_json",
          }),
        }),
      );
      expect(mutation.status).toBe(200);
      const mutationBody = (await mutation.json()) as {
        status: string;
        value: unknown;
        version: number;
      };
      expect(mutationBody.status).toBe("success");
      expect(typeof mutationBody.version).toBe("number");

      const query = await handler(
        new Request("http://localhost/api/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: "messages:list",
            args: [convexToJson({ room: "general" })],
          }),
        }),
      );
      const queryBody = (await query.json()) as {
        status: string;
        value: unknown;
      };
      expect(queryBody.status).toBe("success");
      const list = jsonToConvex(queryBody.value) as Array<{ body: string }>;
      expect(list[0]?.body).toBe("hi");
    } finally {
      close();
    }
  });

  test("没有返回值的 mutation 返回 value: null", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      const send = await handler(
        new Request("http://localhost/api/mutation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: "messages:send",
            args: [convexToJson({ room: "r", author: "a", body: "b" })],
          }),
        }),
      );
      const { value: id } = (await send.json()) as { value: string };

      const rename = await handler(
        new Request("http://localhost/api/mutation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: "messages:rename",
            args: [convexToJson({ id, body: "next" })],
          }),
        }),
      );
      expect(rename.status).toBe(200);
      const body = (await rename.json()) as { status: string; value: unknown };
      expect(body.status).toBe("success");
      expect(body.value).toBeNull();
    } finally {
      close();
    }
  });

  test("UDF 错误返回 560 与 errorMessage", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      const response = await handler(
        new Request("http://localhost/api/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "messages:missing", args: [{}] }),
        }),
      );
      expect(response.status).toBe(560);
      const body = (await response.json()) as {
        status: string;
        errorMessage: string;
      };
      expect(body.status).toBe("error");
      expect(body.errorMessage).toContain("not registered");
    } finally {
      close();
    }
  });

  test("文件上传 -> 下载", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      const uploadUrl = await engine.storage.generateUploadUrl();
      // 未配置 deploymentUrl 时 URL 是相对路径，测试里补上 origin。
      const upload = await handler(
        new Request(`http://localhost${uploadUrl}`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "hello file",
        }),
      );
      expect(upload.status).toBe(200);
      const { storageId } = (await upload.json()) as { storageId: string };

      const download = await handler(
        new Request(`http://localhost/_storage/file/${storageId}`),
      );
      expect(download.status).toBe(200);
      expect(download.headers.get("content-type")).toBe("text/plain");
      expect(await download.text()).toBe("hello file");

      // token 一次性：重复使用应当失败。
      const again = await handler(
        new Request(`http://localhost${uploadUrl}`, {
          method: "POST",
          body: "x",
        }),
      );
      expect(again.status).toBe(403);
    } finally {
      close();
    }
  });

  test("CORS 预检", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      const response = await handler(
        new Request("http://localhost/api/query", { method: "OPTIONS" }),
      );
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
    } finally {
      close();
    }
  });
});
