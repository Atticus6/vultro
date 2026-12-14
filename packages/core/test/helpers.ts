/**
 * 测试工具：内存 SQLite（bun:sqlite）+ 内存 KV。
 *
 * 这里刻意不依赖 Nitro / db0：内核只要求 `SqlDatabase` / `KeyValueStore`，
 * 因此测试可以毫秒级跑完，也证明内核确实是平台无关的。
 */

import { Database } from "bun:sqlite";

import { v } from "convex/values";

import type { KeyValueStore } from "../src/context.ts";
import { Engine } from "../src/engine.ts";
import { action, mutation, query } from "../src/functions.ts";
import type { VultroPlatform } from "../src/platform.ts";
import { defineSchema, defineTable } from "../src/schema.ts";
import type { SqlDatabase, SqlStatement } from "../src/store.ts";

/** 内存 KV；实现 `getItemRaw` / `setItemRaw` 以便测试文件存储。 */
export class MemoryKv implements KeyValueStore {
  readonly data = new Map<string, unknown>();

  async getItem(key: string): Promise<unknown> {
    return this.data.get(key) ?? null;
  }

  async setItem(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    this.data.delete(key);
  }

  async getItemRaw(key: string): Promise<Uint8Array | string | null> {
    const value = this.data.get(key);
    if (value === undefined) return null;
    if (typeof value === "string") return value;
    return value as Uint8Array;
  }

  async setItemRaw(key: string, value: Uint8Array): Promise<void> {
    this.data.set(key, value);
  }
}

/** bun:sqlite 能接受的参数类型。 */
type SqlBinding = string | number | bigint | boolean | null | Uint8Array;

/**
 * 用 Bun 内置的 `bun:sqlite` 把内存库适配成内核的 `SqlDatabase`。
 *
 * 内核（`store.ts` / `engine.ts`）只依赖 `prepare` / `exec` 这组异步接口，
 * 生产环境里由 Nitro 的数据库 connector 提供；测试直接用 bun:sqlite，
 * 不必再引入 db0 之类的驱动层。
 */
export class BunSqliteDatabase implements SqlDatabase {
  /** 只有一个方言；`store.commit` 因此会走 `BEGIN IMMEDIATE` 事务分支。 */
  readonly dialect = "sqlite";
  /** 支持交互式事务。 */
  readonly capabilities = { transactions: true };

  /** 底层连接；默认 `:memory:`，进程结束即释放。 */
  private readonly db: Database;

  constructor(db: Database = new Database(":memory:")) {
    this.db = db;
  }

  prepare(sql: string): SqlStatement {
    // bun:sqlite 的语句是同步的，这里包一层 Promise 以匹配内核的异步接口；
    // 参数累积在闭包里，支持 `prepare().bind(a).bind(b)` 的链式写法。
    const statement = (params: SqlBinding[]): SqlStatement => ({
      bind: (...values: unknown[]) =>
        statement([...params, ...(values as SqlBinding[])]),
      all: async <T = Record<string, unknown>>() =>
        this.db.query(sql).all(...params) as T[],
      get: async <T = Record<string, unknown>>() =>
        (this.db.query(sql).get(...params) ?? null) as T | null,
      run: async () => this.db.query(sql).run(...params),
    });
    return statement([]);
  }

  async exec(sql: string): Promise<void> {
    // `exec` 支持一次执行多条语句（建表 / 事务控制）。
    this.db.exec(sql);
  }

  /** 关闭连接；`createTestEngine().close()` 会调用。 */
  async dispose(): Promise<void> {
    this.db.close();
  }
}

/** 创建内存数据库。 */
export function createMemoryDatabase(): BunSqliteDatabase {
  return new BunSqliteDatabase();
}

/** 测试用的 schema。 */
export function testSchema() {
  return defineSchema({
    messages: defineTable({
      room: v.string(),
      author: v.string(),
      body: v.string(),
      at: v.number(),
    })
      .index("by_room", ["room"])
      .index("by_room_at", ["room", "at"]),
  });
}

/** 测试用的函数模块。 */
export function testModules(): Record<string, Record<string, unknown>> {
  return {
    messages: {
      list: query({
        args: { room: v.string() },
        handler: async (ctx: any, args: { room: string }) =>
          ctx.db
            .query("messages")
            .withIndex("by_room", (q: any) => q.eq("room", args.room))
            .order("desc")
            .take(50),
      }),
      all: query({
        args: {},
        handler: async (ctx: any) => ctx.db.query("messages").collect(),
      }),
      count: query({
        args: {},
        handler: async (ctx: any) => {
          const docs = await ctx.db.query("messages").collect();
          return docs.length;
        },
      }),
      send: mutation({
        args: { room: v.string(), author: v.string(), body: v.string() },
        handler: async (ctx: any, args: any) =>
          ctx.db.insert("messages", {
            room: args.room,
            author: args.author,
            body: args.body,
            at: Date.now(),
          }),
      }),
      rename: mutation({
        args: { id: v.string(), body: v.string() },
        handler: async (ctx: any, args: any) => {
          await ctx.db.patch(args.id, { body: args.body });
        },
      }),
      remove: mutation({
        args: { id: v.string() },
        handler: async (ctx: any, args: any) => {
          await ctx.db.delete(args.id);
        },
      }),
      /** 事务失败测试：先写一条再抛错，最终不应该留下任何文档。 */
      failAfterInsert: mutation({
        args: {},
        handler: async (ctx: any) => {
          ctx.db.insert("messages", {
            room: "x",
            author: "x",
            body: "x",
            at: 0,
          });
          throw new Error("boom");
        },
      }),
      echo: action({
        args: { text: v.string() },
        handler: async (ctx: any, args: { text: string }) => {
          const count = await ctx.runQuery("messages:count", {});
          return { text: args.text, count };
        },
      }),
    },
  };
}

/** 创建测试引擎。 */
export async function createTestEngine(
  options: {
    adminToken?: string;
    prefix?: string;
    /** 覆盖模块表（默认使用 `testModules()`）。 */
    modules?: Record<string, Record<string, unknown>>;
    /** 覆盖 schema（默认使用 `testSchema()`）。 */
    schema?: unknown;
    /** 复用已有数据库（例如测试重启后的任务恢复）。 */
    database?: ReturnType<typeof createMemoryDatabase>;
    /** `convex/http.ts` 的 router 列表。 */
    httpRouters?: unknown[];
    /** `convex/crons.ts` 的 `cronJobs()` 对象。 */
    crons?: unknown;
    /** `convex/convex.config.ts` 挂载的组件。 */
    components?: Record<string, unknown>;
    /** 平台 telemetry 注入；测试用 fake。 */
    platform?: VultroPlatform;
    /** 首次启动的默认环境变量。 */
    initialEnvVars?: Array<{ name: string; value: string }>;
  } = {},
): Promise<{
  engine: Engine;
  kv: MemoryKv;
  database: ReturnType<typeof createMemoryDatabase>;
  close: () => void;
}> {
  const database = options.database ?? createMemoryDatabase();
  const kv = new MemoryKv();
  const engine = await Engine.create({
    database: database as never,
    kv,
    schema: options.schema ?? testSchema(),
    modules: options.modules ?? testModules(),
    ...(options.adminToken ? { adminToken: options.adminToken } : {}),
    ...(options.prefix ? { prefix: options.prefix } : {}),
    ...(options.httpRouters ? { httpRouters: options.httpRouters } : {}),
    ...(options.crons !== undefined ? { crons: options.crons } : {}),
    ...(options.components ? { components: options.components } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.initialEnvVars
      ? { initialEnvVars: options.initialEnvVars }
      : {}),
  } as Parameters<typeof Engine.create>[0]);
  return {
    engine,
    kv,
    database,
    close: () => {
      engine.close();
      // 复用外部数据库时由调用方负责 dispose。
      if (options.database) return;
      // 关闭内存连接（异步签名与其它平台 adapter 保持一致）。
      void database.dispose();
    },
  };
}
