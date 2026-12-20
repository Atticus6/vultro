import { describe, expect, test } from "bun:test";
import { diffDocuments } from "../src/lib/doc-changes";
import type { DocumentValue } from "../src/lib/system-types";

/** Builds a document the way `paginatedTableDocuments` returns it. */
function doc(id: string, fields: Record<string, unknown> = {}): DocumentValue {
  return { _id: id, _creationTime: 1, ...fields };
}

describe("diffDocuments", () => {
  test("marks every document as added when the previous page was empty", () => {
    const changes = diffDocuments([], [doc("a"), doc("b")]);
    expect([...changes.added].sort()).toEqual(["a", "b"]);
    expect(changes.fields.size).toBe(0);
  });

  test("reports only the fields whose value changed", () => {
    const changes = diffDocuments(
      [doc("a", { body: "hello", author: "me" })],
      [doc("a", { body: "hello world", author: "me" })],
    );
    expect(changes.added.size).toBe(0);
    expect([...(changes.fields.get("a") ?? [])]).toEqual(["body"]);
  });

  test("counts added and removed fields as changes", () => {
    const added = diffDocuments(
      [doc("a", { body: "x" })],
      [doc("a", { body: "x", author: "me" })],
    );
    expect([...(added.fields.get("a") ?? [])]).toEqual(["author"]);

    const removed = diffDocuments(
      [doc("a", { body: "x", author: "me" })],
      [doc("a", { body: "x" })],
    );
    expect([...(removed.fields.get("a") ?? [])]).toEqual(["author"]);
  });

  test("compares arrays, nested objects and type changes", () => {
    const array = diffDocuments(
      [doc("a", { embedding: [0.1, 0.2] })],
      [doc("a", { embedding: [0.1, 0.3] })],
    );
    expect([...(array.fields.get("a") ?? [])]).toEqual(["embedding"]);

    const nested = diffDocuments(
      [doc("a", { meta: { tags: ["x"], done: false } })],
      [doc("a", { meta: { tags: ["x"], done: true } })],
    );
    expect([...(nested.fields.get("a") ?? [])]).toEqual(["meta"]);

    const type = diffDocuments([doc("a", { size: 1 })], [doc("a", { size: "1" })]);
    expect([...(type.fields.get("a") ?? [])]).toEqual(["size"]);
  });

  test("ignores unchanged documents, reordering and removals", () => {
    const changes = diffDocuments(
      [doc("a", { body: "x" }), doc("b", { body: "y" })],
      [doc("b", { body: "y" }), doc("a", { body: "x" })],
    );
    expect(changes.added.size).toBe(0);
    expect(changes.fields.size).toBe(0);

    const removal = diffDocuments([doc("a"), doc("b")], [doc("a")]);
    expect(removal.added.size).toBe(0);
    expect(removal.fields.size).toBe(0);
  });

  test("detects a change mixed with an insertion", () => {
    const changes = diffDocuments(
      [doc("a", { body: "x" })],
      [doc("c", { body: "new" }), doc("a", { body: "changed" })],
    );
    expect([...changes.added]).toEqual(["c"]);
    expect([...(changes.fields.get("a") ?? [])]).toEqual(["body"]);
    expect(changes.fields.has("c")).toBe(false);
  });
});
