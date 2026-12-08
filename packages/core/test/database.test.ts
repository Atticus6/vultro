import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { QueryBuilder, Transaction } from "../src/database.ts";
import { DocumentStore } from "../../docstore-sqlite/src/store.ts";
import { readSchema } from "../src/schema.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  messages: defineTable({
    body: v.string(),
    channel: v.string(),
    score: v.number(),
  })
    .index("by_channel", ["channel"])
    .index("by_channel_score", ["channel", "score"]),
});

function seed() {
  const context = createTestRuntime({ schema, modules: {} });
  // Every document gets its own commit timestamp. In Convex, documents inserted by
  // one mutation share `_creationTime`, which makes the default ordering fall back to
  // id order; the documents are committed in separate transactions here so the
  // assertions stay stable.
  const ids = [
    insertOne(context, { body: "a", channel: "general", score: 3 }),
    insertOne(context, { body: "b", channel: "general", score: 1 }),
    insertOne(context, { body: "c", channel: "random", score: 2 }),
  ];
  return { ...context, ids };
}

function insertOne(
  context: ReturnType<typeof createTestRuntime>,
  document: { body: string; channel: string; score: number },
) {
  const tx = new Transaction(context.runtime.store, context.runtime.store.nextCommitTs());
  const id = tx.insert("messages", document);
  tx.commit();
  return id;
}

describe("document store and transactions", () => {
  test("an inserted document is readable by id with system fields generated", () => {
    const { runtime, db } = createTestRuntime({ schema, modules: {} });
    const commitTs = runtime.store.nextCommitTs();
    const tx = new Transaction(runtime.store, commitTs);
    const id = tx.insert("messages", { body: "hello", channel: "general", score: 1 });
    const doc = tx.get("messages", id);
    expect(doc).toMatchObject({ _id: id, body: "hello", channel: "general", score: 1 });
    expect(doc!._creationTime).toBe(commitTs);
    expect(tx.getById(id)).toEqual(doc);
    tx.commit();

    const read = new Transaction(runtime.store, runtime.store.commitTs, true);
    expect(read.get("messages", id)).toMatchObject({ body: "hello" });
    expect(runtime.store.commitTs).toBe(commitTs);
    db.close();
  });

  test("an uncommitted transaction does not affect others (rollback semantics)", () => {
    const { runtime, db } = createTestRuntime({ schema, modules: {} });
    const tx = new Transaction(runtime.store, runtime.store.nextCommitTs());
    tx.insert("messages", { body: "ghost", channel: "general", score: 0 });
    // Deliberately never committed
    const reader = new Transaction(runtime.store, runtime.store.commitTs, true);
    expect(reader.scan("messages")).toHaveLength(0);
    db.close();
  });

  test("patch / replace / delete are visible inside the transaction and persisted afterwards", () => {
    const { runtime, db } = createTestRuntime({ schema, modules: {} });
    const tx = new Transaction(runtime.store, runtime.store.nextCommitTs());
    const id = tx.insert("messages", { body: "v1", channel: "general", score: 1 });
    tx.patch("messages", id, { body: "v2", score: 2 });
    expect(tx.get("messages", id)).toMatchObject({
      body: "v2",
      score: 2,
      channel: "general",
    });
    tx.replace("messages", id, { body: "v3", channel: "random", score: 3 });
    expect(tx.get("messages", id)).toMatchObject({
      body: "v3",
      channel: "random",
      score: 3,
    });
    tx.commit();

    const writer = new Transaction(runtime.store, runtime.store.nextCommitTs());
    writer.patch("messages", id, { body: "v4" });
    expect(writer.getById(id)).toMatchObject({ body: "v4", channel: "random" });
    writer.delete("messages", id);
    expect(writer.getById(id)).toBeNull();
    writer.commit();

    const reader = new Transaction(runtime.store, runtime.store.commitTs, true);
    expect(reader.getById(id)).toBeNull();
    db.close();
  });

  test("schema validation rejects missing fields, extra fields and wrong types", () => {
    const { runtime, db } = createTestRuntime({ schema, modules: {} });
    const tx = new Transaction(runtime.store, runtime.store.nextCommitTs());
    expect(() =>
      tx.insert("messages", { body: "x", channel: "general" } as never),
    ).toThrow(/score/);
    expect(() =>
      tx.insert("messages", {
        body: "x",
        channel: "general",
        score: 1,
        extra: true,
      } as never),
    ).toThrow(/unexpected field/);
    expect(() =>
      tx.insert("messages", { body: 42, channel: "general", score: 1 } as never),
    ).toThrow(/expected string/);
    db.close();
  });

  test("inserting must not accept hand-written system fields", () => {
    const { runtime, db } = createTestRuntime({ schema, modules: {} });
    const tx = new Transaction(runtime.store, runtime.store.nextCommitTs());
    expect(() =>
      tx.insert("messages", {
        _id: "abc",
        body: "x",
        channel: "general",
        score: 1,
      } as never),
    ).toThrow(/system fields/);
    db.close();
  });
});

describe("query builder", () => {
  test("orders by creation time by default and supports order desc", async () => {
    const { runtime, db } = seed();
    const tx = new Transaction(runtime.store, runtime.store.commitTs, true);
    const asc = await new QueryBuilder(tx, "messages").collect();
    expect(asc.map((doc) => doc.body)).toEqual(["a", "b", "c"]);

    const desc = await new QueryBuilder(tx, "messages").order("desc").collect();
    expect(desc.map((doc) => doc.body)).toEqual(["c", "b", "a"]);
    db.close();
  });

  test("withIndex supports equality, ranges and composite ordering", async () => {
    const { runtime, db } = seed();
    const tx = new Transaction(runtime.store, runtime.store.commitTs, true);

    const general = await new QueryBuilder(tx, "messages")
      .withIndex("by_channel", (q) => q.eq("channel", "general"))
      .collect();
    expect(general.map((doc) => doc.body)).toEqual(["a", "b"]);

    const scores = await new QueryBuilder(tx, "messages")
      .withIndex("by_channel_score", (q) => q.eq("channel", "general").gte("score", 1))
      .order("desc")
      .collect();
    expect(scores.map((doc) => doc.body)).toEqual(["a", "b"]);

    const ranged = await new QueryBuilder(tx, "messages")
      .withIndex("by_channel_score", (q) => q.gte("score", 1).lt("score", 3))
      .collect();
    expect(ranged.map((doc) => doc.body).sort()).toEqual(["b", "c"]);
    db.close();
  });

  test("filter supports comparisons and and/or/not", async () => {
    const { runtime, db } = seed();
    const tx = new Transaction(runtime.store, runtime.store.commitTs, true);
    const result = await new QueryBuilder(tx, "messages")
      .filter((q) =>
        q.and(q.eq(q.field("channel"), "general"), q.not(q.lt(q.field("score"), 2))),
      )
      .collect();
    expect(result.map((doc) => doc.body)).toEqual(["a"]);
    db.close();
  });

  test("take / first / unique / pagination", async () => {
    const { runtime, db } = seed();
    const tx = new Transaction(runtime.store, runtime.store.commitTs, true);

    expect((await new QueryBuilder(tx, "messages").take(2)).map((d) => d.body)).toEqual([
      "a",
      "b",
    ]);
    expect((await new QueryBuilder(tx, "messages").first())?.body).toBe("a");
    expect(
      await new QueryBuilder(tx, "messages")
        .filter((q) => q.eq(q.field("body"), "missing"))
        .unique(),
    ).toBeNull();
    await expect(new QueryBuilder(tx, "messages").unique()).rejects.toThrow(/multiple/);

    const firstPage = await new QueryBuilder(tx, "messages").paginate({
      numItems: 2,
      cursor: null,
    });
    expect(firstPage.page.map((d) => d.body)).toEqual(["a", "b"]);
    expect(firstPage.isDone).toBe(false);

    const secondPage = await new QueryBuilder(tx, "messages").paginate({
      numItems: 2,
      cursor: firstPage.continueCursor,
    });
    expect(secondPage.page.map((d) => d.body)).toEqual(["c"]);
    expect(secondPage.isDone).toBe(true);

    const descPage = await new QueryBuilder(tx, "messages")
      .order("desc")
      .paginate({ numItems: 2, cursor: null });
    expect(descPage.page.map((d) => d.body)).toEqual(["c", "b"]);
    const descPage2 = await new QueryBuilder(tx, "messages")
      .order("desc")
      .paginate({ numItems: 2, cursor: descPage.continueCursor });
    expect(descPage2.page.map((d) => d.body)).toEqual(["a"]);
    db.close();
  });

  test("queries support for await async iteration", async () => {
    const { runtime, db } = seed();
    const tx = new Transaction(runtime.store, runtime.store.commitTs, true);
    const bodies: string[] = [];
    for await (const doc of new QueryBuilder(tx, "messages")) {
      bodies.push(doc.body as string);
    }
    expect(bodies).toEqual(["a", "b", "c"]);
    db.close();
  });

  test("unique indexes can be looked up", async () => {
    const uniqueSchema = defineSchema({
      users: defineTable({ email: v.string() }).index("by_email", ["email"]),
    });
    const { runtime, db } = createTestRuntime({ schema: uniqueSchema, modules: {} });
    const tx = new Transaction(runtime.store, runtime.store.nextCommitTs());
    tx.insert("users", { email: "a@example.com" });
    tx.insert("users", { email: "b@example.com" });
    tx.commit();

    const reader = new Transaction(runtime.store, runtime.store.commitTs, true);
    const user = await new QueryBuilder(reader, "users")
      .withIndex("by_email", (q) => q.eq("email", "b@example.com"))
      .unique();
    expect(user).toMatchObject({ email: "b@example.com" });
    db.close();
  });

  test("unknown tables / unknown indexes produce a clear error", async () => {
    const { runtime, db } = seed();
    const tx = new Transaction(runtime.store, runtime.store.commitTs, true);
    await expect(new QueryBuilder(tx, "nope").collect()).rejects.toThrow(
      /not in this schema/,
    );
    expect(() =>
      new QueryBuilder(tx, "messages").withIndex("missing", (q) => q.eq("x", 1)),
    ).toThrow(/not defined/);
    db.close();
  });

  test("simulating a Durable Object restart: table numbers and indexes are restored", async () => {
    const { runtime, db, sql } = seed();
    const originalNumber = runtime.store.getTable("messages").number;

    // Reinitialize with a fresh SchemaInfo (table numbers starting at 0) on the same
    // SQL storage, equivalent to reconstructing the runtime after a Durable Object
    // restart.
    const restarted = new DocumentStore(sql, readSchema(schema));
    restarted.initialize();
    const table = restarted.getTable("messages");
    expect(table.number).toBe(originalNumber);

    const index = table.indexes.get("by_channel")!;
    const general = restarted.findIndexDocIds(table, index, "channel", "general");
    expect(general.size).toBe(2);
    const reader = new Transaction(restarted, restarted.commitTs, true);
    const docs = await new QueryBuilder(reader, "messages")
      .withIndex("by_channel", (q) => q.eq("channel", "general"))
      .collect();
    expect(docs.map((doc) => doc.body)).toEqual(["a", "b"]);
    db.close();
  });

  test("indexes update after commit and support incremental edits", async () => {
    const { runtime, db } = seed();
    const writer = new Transaction(runtime.store, runtime.store.nextCommitTs());
    const target = writer.scan("messages").find((doc) => doc.body === "a")!;
    writer.patch("messages", target._id, { channel: "moved" });
    writer.commit();

    const reader = new Transaction(runtime.store, runtime.store.commitTs, true);
    const moved = await new QueryBuilder(reader, "messages")
      .withIndex("by_channel", (q) => q.eq("channel", "moved"))
      .collect();
    expect(moved.map((doc) => doc.body)).toEqual(["a"]);

    const old = await new QueryBuilder(reader, "messages")
      .withIndex("by_channel", (q) => q.eq("channel", "general"))
      .collect();
    expect(old.map((doc) => doc.body)).toEqual(["b"]);
    db.close();
  });
});
