import { describe, expect, test } from "bun:test";
import { httpRouter, makeFunctionReference } from "convex/server";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  createHttpApi,
  httpAction,
  mutation,
  query,
  type Runtime,
} from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});

const http = httpRouter();

http.route({
  path: "/echo",
  method: "POST",
  handler: httpAction(async (_ctx, request) => {
    const body = await request.json();
    return Response.json({ echo: body, path: new URL(request.url).pathname });
  }),
});

http.route({
  path: "/notes",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const notes = await ctx.runQuery(
      makeFunctionReference<"query">("notes:list") as never,
    );
    return Response.json({ notes });
  }),
});

http.route({
  path: "/add",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = (await request.json()) as { text: string };
    const id = await ctx.runMutation(
      makeFunctionReference<"mutation">("notes:add") as never,
      { text: body.text },
    );
    return Response.json({ id }, { status: 201 });
  }),
});

const modules = {
  notes: {
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").collect(),
    }),
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => ctx.db.insert("notes", args),
    }),
  },
  http,
};

function setup() {
  const context = createTestRuntime({ schema, modules });
  const httpApi = createHttpApi(context.runtime);
  return {
    ...context,
    request: (path: string, init?: RequestInit) =>
      httpApi(new Request(`http://localhost${path}`, init)),
  };
}

function runtimeOf(context: ReturnType<typeof setup>): Runtime {
  return context.runtime;
}

describe("convex/http.ts 路由", () => {
  test("POST 自定义路由并解析 JSON", async () => {
    const context = setup();
    try {
      const response = await context.request("/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hello: "world" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        echo: { hello: "world" },
        path: "/echo",
      });
    } finally {
      context.db.close();
    }
  });

  test("HTTP action 可以通过 ctx.runQuery / ctx.runMutation 访问数据库", async () => {
    const context = setup();
    try {
      const added = await context.request("/add", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "from http" }),
      });
      expect(added.status).toBe(201);

      const list = await context.request("/notes");
      const body = (await list.json()) as { notes: Array<{ text: string }> };
      expect(body.notes).toEqual([expect.objectContaining({ text: "from http" })]);
    } finally {
      context.db.close();
    }
  });

  test("/_http 前缀会改写 request path，HEAD 复用 GET 且没有 body", async () => {
    const context = setup();
    try {
      const prefixed = await context.request("/_http/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "prefix" }),
      });
      expect(await prefixed.json()).toEqual({
        echo: { from: "prefix" },
        path: "/echo",
      });

      const head = await context.request("/notes", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
    } finally {
      context.db.close();
    }
  });

  test("未注册的路径回退到内核 404，/health 不会被 HTTP 路由抢占", async () => {
    const context = setup();
    try {
      const missing = await context.request("/missing", { method: "POST" });
      expect(missing.status).toBe(404);

      const health = await context.request("/health");
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ ok: true });

      expect(runtimeOf(context).listHttpRoutes()).toEqual(
        expect.arrayContaining([
          { path: "/echo", method: "POST" },
          { path: "/notes", method: "GET" },
        ]),
      );
    } finally {
      context.db.close();
    }
  });
});
