import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { DashboardService, mutation, query } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string() }).index("by_text", ["text"]),
});

const modules = {
  notes: {
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").order("desc").take(50),
    }),
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) =>
        ctx.db.insert("notes", { text: args.text }),
    }),
  },
};

function setup(options: ConstructorParameters<typeof DashboardService>[1] = {}) {
  const context = createTestRuntime({ schema, modules });
  const dashboard = new DashboardService(context.runtime, options);
  return { ...context, dashboard };
}

function request(
  dashboard: DashboardService,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return dashboard.handle(new Request(`http://localhost${path}`, init));
}

const auth = { "x-vultro-admin-key": "secret" };

describe("Local Dashboard", () => {
  test("页面与 session 探针", async () => {
    const { dashboard, db } = setup();
    const page = await request(dashboard, "/_dashboard");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Vultro Dashboard");

    const session = await request(dashboard, "/_dashboard/api/session");
    expect(await session.json()).toMatchObject({
      ok: true,
      authRequired: false,
      readOnly: false,
    });
    db.close();
  });

  test("admin token 保护 API，页面本身仍可加载", async () => {
    const { dashboard, db } = setup({ adminToken: "secret" });
    expect((await request(dashboard, "/_dashboard")).status).toBe(200);
    expect((await request(dashboard, "/_dashboard/api/tables")).status).toBe(401);

    const authorized = await request(dashboard, "/_dashboard/api/tables", {
      headers: auth,
    });
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toMatchObject({ ok: true });

    const login = await request(dashboard, "/_dashboard/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ adminKey: "secret" }),
    });
    expect(await login.json()).toMatchObject({ ok: true });
    db.close();
  });

  test("未配置 token 时，非 localhost 请求默认拒绝 API", async () => {
    const { dashboard, db } = setup();
    const remote = await dashboard.handle(
      new Request("https://play.example.com/_dashboard/api/tables"),
    );
    expect(remote.status).toBe(401);
    const session = await dashboard.handle(
      new Request("https://play.example.com/_dashboard/api/session"),
    );
    expect(await session.json()).toMatchObject({
      ok: true,
      authRequired: true,
    });
    db.close();
  });

  test("表浏览、插入、修改、删除与搜索", async () => {
    const { dashboard, db } = setup();
    const inserted = await request(dashboard, "/_dashboard/api/tables/notes/insert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ document: { text: "from dashboard" } }),
    });
    const insertedBody = (await inserted.json()) as { id: string };
    expect(typeof insertedBody.id).toBe("string");

    const list = await request(dashboard, "/_dashboard/api/tables/notes?search=dashboard");
    const listBody = (await list.json()) as any;
    expect(listBody.total).toBe(1);
    expect(listBody.documents[0].text).toBe("from dashboard");

    await request(dashboard, "/_dashboard/api/tables/notes/patch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: insertedBody.id, patch: { text: "edited" } }),
    });
    const edited = await request(dashboard, "/_dashboard/api/tables/notes");
    expect(((await edited.json()) as any).documents[0].text).toBe("edited");

    await request(dashboard, "/_dashboard/api/tables/notes/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: insertedBody.id }),
    });
    const empty = await request(dashboard, "/_dashboard/api/tables/notes");
    expect(((await empty.json()) as any).total).toBe(0);
    db.close();
  });

  test("schema、functions、analytics、logs", async () => {
    const { dashboard, db } = setup();
    const schemaResponse = await request(dashboard, "/_dashboard/api/schema");
    const schemaBody = (await schemaResponse.json()) as any;
    expect(schemaBody.tables[0]).toMatchObject({ name: "notes" });
    expect(schemaBody.tables[0].validator).toContain("text");

    const functions = await request(dashboard, "/_dashboard/api/functions");
    const functionBody = (await functions.json()) as any;
    expect(functionBody.functions.map((fn: any) => fn.path)).toContain("notes:add");

    const run = await request(dashboard, "/_dashboard/api/functions/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "notes:add", args: { text: "via function" } }),
    });
    const runBody = (await run.json()) as any;
    expect(runBody).toMatchObject({ ok: true, kind: "mutation" });

    const analytics = await request(dashboard, "/_dashboard/api/analytics");
    expect(await analytics.json()).toMatchObject({
      ok: true,
      totalDocuments: 1,
      totalFunctions: 2,
    });

    const logs = await request(dashboard, "/_dashboard/api/logs");
    const logsBody = (await logs.json()) as any;
    expect(logsBody.logs.some((entry: any) => entry.path === "notes:add")).toBe(true);
    db.close();
  });

  test("read-only 模式拒绝写入与 mutation", async () => {
    const { dashboard, db } = setup({ readOnly: true });
    const insert = await request(dashboard, "/_dashboard/api/tables/notes/insert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ document: { text: "nope" } }),
    });
    expect(insert.status).toBe(400);
    expect(((await insert.json()) as any).error).toContain("read-only");

    const runMutation = await request(dashboard, "/_dashboard/api/functions/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "notes:add", args: { text: "nope" } }),
    });
    expect(((await runMutation.json()) as any).error).toContain("read-only");
    db.close();
  });
});
