import { describe, expect, test } from "bun:test";
import {
  DashboardApiError,
  dashboardApiUrl,
  normalizeDeploymentUrl,
  createDashboardClient,
} from "../src/lib/api";

describe("deployment URL", () => {
  test("规范化地址：补协议、去尾部斜杠", () => {
    expect(normalizeDeploymentUrl("localhost:8787")).toBe("http://localhost:8787");
    expect(normalizeDeploymentUrl(" http://localhost:8787/ ")).toBe("http://localhost:8787");
    expect(normalizeDeploymentUrl("https://example.com/base/")).toBe(
      "https://example.com/base",
    );
  });

  test("拒绝空地址与非 http(s) 协议", () => {
    expect(() => normalizeDeploymentUrl("   ")).toThrow("不能为空");
    expect(() => normalizeDeploymentUrl("ftp://example.com")).toThrow("http(s)");
    expect(() => normalizeDeploymentUrl("not a url")).toThrow();
  });

  test("API 地址按约定拼接", () => {
    expect(dashboardApiUrl("localhost:8787", "tables")).toBe(
      "http://localhost:8787/_dashboard/api/tables",
    );
    expect(dashboardApiUrl("http://localhost:8787/", "/session")).toBe(
      "http://localhost:8787/_dashboard/api/session",
    );
  });
});

/** 记录请求并返回预置响应的假 fetch。 */
function fakeFetch(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { impl, calls };
}

describe("dashboard 客户端", () => {
  test("GET session 与 admin key header", async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({ ok: true, authRequired: false, readOnly: false, version: 3 }),
    );
    const client = createDashboardClient({
      deploymentUrl: "http://localhost:8787/",
      adminKey: "secret",
      fetchImpl: impl,
    });

    const session = await client.session();
    expect(session.version).toBe(3);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://localhost:8787/_dashboard/api/session");
    expect(new Headers(calls[0]?.init?.headers).get("x-vultro-admin-key")).toBe("secret");
  });

  test("文档查询带上分页与搜索参数", async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({ ok: true, table: "todos", total: 0, limit: 50, offset: 0, documents: [] }),
    );
    const client = createDashboardClient({
      deploymentUrl: "http://localhost:8787",
      fetchImpl: impl,
    });

    await client.documents("todos", { limit: 20, offset: 40, search: "hello world" });
    expect(calls[0]?.url).toBe(
      "http://localhost:8787/_dashboard/api/tables/todos?limit=20&offset=40&search=hello+world",
    );
  });

  test("写操作发送 JSON body 与 content-type", async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({ ok: true, id: "abc", version: 4 }),
    );
    const client = createDashboardClient({
      deploymentUrl: "http://localhost:8787",
      fetchImpl: impl,
    });

    await client.insertDocument("todos", { text: "hi" });
    const init = calls[0]?.init;
    expect(calls[0]?.url).toBe("http://localhost:8787/_dashboard/api/tables/todos/insert");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(init?.body).toBe(JSON.stringify({ document: { text: "hi" } }));
  });

  test("服务端错误转换成 DashboardApiError", async () => {
    const { impl } = fakeFetch(() =>
      Response.json({ ok: false, error: "Dashboard is read-only" }, { status: 400 }),
    );
    const client = createDashboardClient({
      deploymentUrl: "http://localhost:8787",
      fetchImpl: impl,
    });

    await expect(client.clearTable("todos")).rejects.toBeInstanceOf(DashboardApiError);
    await expect(client.clearTable("todos")).rejects.toThrow("read-only");
  });

  test("日志筛选参数按需拼接", async () => {
    const { impl, calls } = fakeFetch(() => Response.json({ ok: true, logs: [] }));
    const client = createDashboardClient({
      deploymentUrl: "http://localhost:8787",
      fetchImpl: impl,
    });

    await client.logs();
    expect(calls[0]?.url).toBe("http://localhost:8787/_dashboard/api/logs");

    await client.logs({ kind: "mutation", status: "error", search: "todos:add" });
    expect(calls[1]?.url).toBe(
      "http://localhost:8787/_dashboard/api/logs?kind=mutation&status=error&search=todos%3Aadd",
    );
  });
});

describe("文件与计划任务客户端", () => {
  test("文件列表把相对 URL 解析成 deployment 绝对地址", async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({
        ok: true,
        total: 1,
        limit: 50,
        offset: 0,
        files: [
          {
            _id: "abc",
            _creationTime: 1,
            sha256: "x",
            size: 3,
            url: "/_storage/file/abc",
          },
        ],
      }),
    );
    const client = createDashboardClient({
      deploymentUrl: "http://localhost:8787",
      fetchImpl: impl,
    });

    const result = await client.storageFiles({ limit: 10, offset: 20 });
    expect(calls[0]?.url).toBe(
      "http://localhost:8787/_dashboard/api/storage?limit=10&offset=20",
    );
    expect(result.files[0]?.url).toBe("http://localhost:8787/_storage/file/abc");
  });

  test("上传文件使用原始 body，不强制 JSON content-type", async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({
        ok: true,
        file: {
          _id: "f1",
          _creationTime: 2,
          sha256: "y",
          size: 3,
          contentType: "image/png",
          url: "/_storage/file/f1",
        },
      }),
    );
    const client = createDashboardClient({
      deploymentUrl: "http://localhost:8787",
      fetchImpl: impl,
    });

    const file = await client.uploadStorageFile(new Uint8Array([1, 2, 3]), "image/png");
    expect(calls[0]?.url).toBe("http://localhost:8787/_dashboard/api/storage/upload");
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("content-type")).toBe("image/png");
    expect(file.url).toBe("http://localhost:8787/_storage/file/f1");
  });

  test("计划任务筛选参数", async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({ ok: true, jobs: [], total: 0, limit: 50, offset: 0 }),
    );
    const client = createDashboardClient({
      deploymentUrl: "http://localhost:8787",
      fetchImpl: impl,
    });

    await client.schedules({ state: "pending", limit: 10, offset: 5 });
    expect(calls[0]?.url).toBe(
      "http://localhost:8787/_dashboard/api/schedules?state=pending&limit=10&offset=5",
    );
  });
});

describe("历史查询客户端", () => {
  test("按表 / 操作 / 分页拼接参数", async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({ ok: true, entries: [], total: 0, limit: 50, offset: 0 }),
    );
    const client = createDashboardClient({
      deploymentUrl: "http://localhost:8787",
      fetchImpl: impl,
    });

    await client.history({ table: "todos", op: "update", limit: 10, offset: 20 });
    expect(calls[0]?.url).toBe(
      "http://localhost:8787/_dashboard/api/history?table=todos&op=update&limit=10&offset=20",
    );
  });
});

describe("部署快照客户端", () => {
  test("创建 / 恢复 / 下载 URL", async () => {
    const { impl, calls } = fakeFetch((url) =>
      url.endsWith("/snapshots")
        ? Response.json({
            ok: true,
            snapshot: {
              id: "snap_1",
              label: "baseline",
              createdAt: 1,
              deploymentVersion: 2,
              documentCount: 3,
              fileCount: 0,
              size: 100,
            },
          })
        : Response.json({ ok: true, result: { tables: 1, documents: 3, components: 0, files: 0, version: 4 } }),
    );
    const client = createDashboardClient({
      deploymentUrl: "http://localhost:8787",
      fetchImpl: impl,
    });

    const created = await client.createSnapshot("baseline");
    expect(created.snapshot.id).toBe("snap_1");
    expect(calls[0]?.url).toBe("http://localhost:8787/_dashboard/api/snapshots");

    await client.restoreSnapshot("snap_1");
    expect(calls[1]?.url).toBe(
      "http://localhost:8787/_dashboard/api/snapshots/snap_1/restore",
    );
    expect(client.snapshotUrl("snap_1")).toBe(
      "http://localhost:8787/_dashboard/api/snapshots/snap_1",
    );
  });
});
