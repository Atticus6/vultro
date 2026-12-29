/**
 * 同步协议测试：用假 socket 走一遍 Connect / ModifyQuerySet / Mutation。
 */

import { describe, expect, test } from "bun:test";

import { v } from "convex/values";

import { mutation, query } from "../src/functions.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { defineSchema, defineTable } from "../src/schema.ts";
import { SyncEngine } from "../src/sync.ts";
import { convexToJson } from "../src/values.ts";
import { createTestEngine, testModules } from "./helpers.ts";

/** 收集服务端消息的假 socket。 */
class FakeSocket {
  readonly messages: ServerMessage[] = [];
  send(data: string): void {
    this.messages.push(JSON.parse(data) as ServerMessage);
  }
  close(): void {}

  /** 等待某类消息出现（轮询，最多 2 秒）。 */
  async waitFor<T extends ServerMessage["type"]>(
    type: T,
    timeoutMs = 2000,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = this.messages.find((message) => message.type === type);
      if (found) return found as Extract<ServerMessage, { type: T }>;
      await Bun.sleep(5);
    }
    throw new Error(
      `Timed out waiting for ${type}; got ${JSON.stringify(this.messages)}`,
    );
  }
}

describe("sync engine", () => {
  test("订阅 -> 收到 QueryUpdated，mutation 后收到 Transition", async () => {
    const { engine, close } = await createTestEngine();
    const sync = new SyncEngine({ engine });
    try {
      const socket = new FakeSocket();
      const connection = sync.attach(socket);

      await sync.receive(
        connection,
        JSON.stringify({ type: "Connect", sessionId: "session-1" }),
      );
      await sync.receive(
        connection,
        JSON.stringify({
          type: "ModifyQuerySet",
          baseVersion: 0,
          newVersion: 1,
          modifications: [
            {
              type: "Add",
              queryId: 7,
              udfPath: "messages:list",
              args: [convexToJson({ room: "general" })],
            },
          ],
        }),
      );

      const first = await socket.waitFor("Transition");
      expect(first.endVersion.querySet).toBe(1);
      expect(first.modifications[0]?.type).toBe("QueryUpdated");

      // 再发一条消息，订阅应当收到新的 Transition。
      await sync.receive(
        connection,
        JSON.stringify({
          type: "Mutation",
          requestId: 3,
          udfPath: "messages:send",
          args: [convexToJson({ room: "general", author: "a", body: "live" })],
        }),
      );

      const response = await socket.waitFor("MutationResponse");
      expect(response.success).toBe(true);
      expect(response.ts).toBeDefined();

      const updated = socket.messages.filter(
        (message) =>
          message.type === "Transition" &&
          message.modifications.some((mod) => mod.type === "QueryUpdated"),
      );
      // 至少两帧：首次订阅 + mutation 广播。
      expect(updated.length).toBeGreaterThanOrEqual(2);
      const last = updated.at(-1) as Extract<
        ServerMessage,
        { type: "Transition" }
      >;
      const modification = last.modifications[0];
      expect(modification?.type).toBe("QueryUpdated");
      if (modification?.type === "QueryUpdated") {
        expect(JSON.stringify(modification.value)).toContain("live");
      }
    } finally {
      sync.close();
      close();
    }
  });

  test("同一连接的消息按到达顺序串行处理", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const { engine, close } = await createTestEngine({
      modules: {
        ...testModules(),
        slow: {
          send: mutation({
            args: { body: v.string() },
            handler: async (ctx: any, args: { body: string }) => {
              markStarted();
              await gate;
              return ctx.db.insert("messages", {
                room: "serial",
                author: "a",
                body: args.body,
                at: Date.now(),
              });
            },
          }),
        },
      },
    });
    const sync = new SyncEngine({ engine });
    try {
      const socket = new FakeSocket();
      const connection = sync.attach(socket);
      await sync.receive(
        connection,
        JSON.stringify({ type: "Connect", sessionId: "serial" }),
      );

      // 第一条 mutation 阻塞期间立刻发送第二条订阅消息；未串行时它会提前
      // 查询旧数据并抢在 MutationResponse 前发出 Transition。
      const first = sync.receive(
        connection,
        JSON.stringify({
          type: "Mutation",
          requestId: 1,
          udfPath: "slow:send",
          args: [convexToJson({ body: "after-gate" })],
        }),
      );
      await started;
      const second = sync.receive(
        connection,
        JSON.stringify({
          type: "ModifyQuerySet",
          baseVersion: 0,
          newVersion: 1,
          modifications: [
            {
              type: "Add",
              queryId: 1,
              udfPath: "messages:list",
              args: [convexToJson({ room: "serial" })],
            },
          ],
        }),
      );

      await Bun.sleep(20);
      expect(
        socket.messages.filter(
          (message) =>
            message.type === "Transition" ||
            message.type === "MutationResponse",
        ),
      ).toHaveLength(0);

      release();
      await Promise.all([first, second]);
      expect((await socket.waitFor("MutationResponse")).success).toBe(true);

      const deadline = Date.now() + 2000;
      let latest: unknown;
      while (Date.now() < deadline) {
        for (const message of socket.messages) {
          if (message.type !== "Transition") continue;
          for (const modification of message.modifications) {
            if (
              modification.type === "QueryUpdated" &&
              JSON.stringify(modification.value).includes("after-gate")
            ) {
              latest = modification.value;
            }
          }
        }
        if (latest !== undefined) break;
        await Bun.sleep(5);
      }
      expect(JSON.stringify(latest)).toContain("after-gate");
    } finally {
      release();
      sync.close();
      close();
    }
  });

  test("直接 engine.runMutation 也会广播给订阅连接，close 后停止通知", async () => {
    const { engine, close } = await createTestEngine();
    const sync = new SyncEngine({ engine });
    try {
      const socket = new FakeSocket();
      const connection = sync.attach(socket);
      await sync.receive(
        connection,
        JSON.stringify({ type: "Connect", sessionId: "direct" }),
      );
      await sync.receive(
        connection,
        JSON.stringify({
          type: "ModifyQuerySet",
          baseVersion: 0,
          newVersion: 1,
          modifications: [
            {
              type: "Add",
              queryId: 1,
              udfPath: "messages:list",
              args: [convexToJson({ room: "direct" })],
            },
          ],
        }),
      );
      await socket.waitFor("Transition");

      // 模拟 HTTP action / 定时任务等非 WebSocket 来源的提交。
      await engine.runMutation("messages:send", {
        room: "direct",
        author: "system",
        body: "pushed-by-engine",
      });

      const deadline = Date.now() + 2000;
      let pushed = false;
      while (Date.now() < deadline) {
        for (const message of socket.messages) {
          if (message.type !== "Transition") continue;
          for (const modification of message.modifications) {
            if (
              modification.type === "QueryUpdated" &&
              JSON.stringify(modification.value).includes("pushed-by-engine")
            ) {
              pushed = true;
            }
          }
        }
        if (pushed) break;
        await Bun.sleep(5);
      }
      expect(pushed).toBe(true);

      sync.close();
      expect(sync.connectionCount).toBe(0);
      const before = socket.messages.length;
      await engine.runMutation("messages:send", {
        room: "direct",
        author: "system",
        body: "after-close",
      });
      await Bun.sleep(20);
      expect(socket.messages.length).toBe(before);
    } finally {
      sync.close();
      close();
    }
  });

  test("componentPath：订阅与 mutation 都进入组件命名空间", async () => {
    const component = {
      schema: defineSchema({ counters: defineTable({ value: v.number() }) }),
      modules: {
        counter: {
          read: query({
            args: {},
            returns: v.number(),
            handler: async (ctx: any) => {
              const doc = await ctx.db.query("counters").first();
              return (doc?.value as number | undefined) ?? 0;
            },
          }),
          increment: mutation({
            args: { by: v.number() },
            returns: v.number(),
            handler: async (ctx: any, args: { by: number }) => {
              const doc = await ctx.db.query("counters").first();
              if (!doc) {
                await ctx.db.insert("counters", { value: args.by });
                return args.by;
              }
              const next = (doc.value as number) + args.by;
              await ctx.db.patch(doc._id, { value: next });
              return next;
            },
          }),
        },
      },
    };
    const { engine, close } = await createTestEngine({
      modules: {
        demo: {
          ping: query({ args: {}, handler: () => "pong" }),
        },
      },
      components: { counter: component },
    });
    const sync = new SyncEngine({ engine });
    try {
      const socket = new FakeSocket();
      const connection = sync.attach(socket, { local: true });
      await sync.receive(
        connection,
        JSON.stringify({ type: "Connect", sessionId: "component" }),
      );
      await sync.receive(
        connection,
        JSON.stringify({
          type: "Mutation",
          requestId: 0,
          udfPath: "counter:increment",
          componentPath: "counter",
          args: [{ by: 9 }],
        }),
      );
      expect((await socket.waitFor("MutationResponse")).success).toBe(false);
      await sync.receive(
        connection,
        JSON.stringify({
          type: "Authenticate",
          tokenType: "Admin",
          value: "local",
          baseVersion: 0,
        }),
      );
      socket.messages.length = 0;
      await sync.receive(
        connection,
        JSON.stringify({
          type: "ModifyQuerySet",
          baseVersion: 0,
          newVersion: 1,
          modifications: [
            {
              type: "Add",
              queryId: 1,
              udfPath: "counter:read",
              componentPath: "counter",
              args: [convexToJson({})],
            },
          ],
        }),
      );

      const first = await socket.waitFor("Transition");
      const initial = first.modifications[0];
      expect(initial?.type).toBe("QueryUpdated");
      if (initial?.type === "QueryUpdated") expect(initial.value).toBe(0);

      await sync.receive(
        connection,
        JSON.stringify({
          type: "Mutation",
          requestId: 2,
          udfPath: "counter:increment",
          componentPath: "counter",
          args: [convexToJson({ by: 2 })],
        }),
      );
      const response = await socket.waitFor("MutationResponse");
      expect(response.success).toBe(true);

      // 等待广播的 Transition 里出现组件里的新值。
      const deadline = Date.now() + 2000;
      let latest: unknown;
      while (Date.now() < deadline) {
        const transitions = socket.messages.filter(
          (message) => message.type === "Transition",
        ) as Array<Extract<ServerMessage, { type: "Transition" }>>;
        for (const transition of transitions) {
          const modification = transition.modifications.find(
            (item) => item.type === "QueryUpdated",
          );
          if (modification?.type === "QueryUpdated") {
            latest = modification.value;
          }
        }
        if (latest === 2) break;
        await Bun.sleep(5);
      }
      expect(latest).toBe(2);
    } finally {
      sync.close();
      close();
    }
  });

  test("Mutation 失败返回 success: false", async () => {
    const { engine, close } = await createTestEngine();
    const sync = new SyncEngine({ engine });
    try {
      const socket = new FakeSocket();
      const connection = sync.attach(socket);
      await sync.receive(
        connection,
        JSON.stringify({ type: "Connect", sessionId: "s" }),
      );
      await sync.receive(
        connection,
        JSON.stringify({
          type: "Mutation",
          requestId: 9,
          udfPath: "messages:missing",
          args: [{}],
        }),
      );
      const response = await socket.waitFor("MutationResponse");
      expect(response.success).toBe(false);
    } finally {
      sync.close();
      close();
    }
  });
});
