import { describe, expect, test } from "bun:test";
import {
  ABSENT,
  documentOfTexts,
  formFieldsOf,
  splitDocument,
  textsOf,
  textToValue,
} from "../src/lib/document-form";

/** Document type returned by `_system/frontend/getSchemas` for the todos table. */
const todosDocumentType = {
  type: "object",
  value: {
    text: { fieldType: { type: "string" }, optional: false, title: "Text" },
    completed: { fieldType: { type: "boolean" }, optional: false },
    priority: { fieldType: { type: "number" }, optional: true },
    note: {
      fieldType: { type: "union", value: [{ type: "string" }, { type: "null" }] },
      optional: false,
      description: "Free-form note",
    },
    labels: { fieldType: { type: "array", value: { type: "string" } }, optional: true },
    ownerId: {
      fieldType: { type: "id", tableName: "users" },
      optional: true,
    },
  },
};

describe("formFieldsOf", () => {
  test("describes scalar, optional, nullable and complex fields", () => {
    const fields = formFieldsOf(todosDocumentType);
    expect(
      fields.map((field) => [field.name, field.kind, field.optional, field.nullable]),
    ).toEqual([
      ["text", "string", false, false],
      ["completed", "boolean", false, false],
      ["priority", "number", true, false],
      // union with null collapses to the one real member and is marked nullable
      ["note", "string", false, true],
      // arrays are edited as JSON, and get a placeholder sample
      ["labels", "json", true, false],
      ["ownerId", "id", true, false],
    ]);
    expect(fields[0]?.title).toBe("Text");
    expect(fields[3]?.description).toBe("Free-form note");
    expect(fields[4]?.sample).toBe("[]");
    expect(fields[5]?.tableName).toBe("users");
  });

  test("a union with several real types falls back to JSON", () => {
    const fields = formFieldsOf({
      type: "object",
      value: {
        mixed: {
          fieldType: {
            type: "union",
            value: [{ type: "string" }, { type: "number" }, { type: "null" }],
          },
          optional: true,
        },
      },
    });
    expect(fields[0]?.kind).toBe("json");
    expect(fields[0]?.nullable).toBe(true);
  });

  test("missing or malformed schema yields no fields", () => {
    expect(formFieldsOf(undefined)).toEqual([]);
    expect(formFieldsOf({ type: "string" })).toEqual([]);
    expect(formFieldsOf({ type: "object", value: null })).toEqual([]);
  });

  test("literal and null validators expose their fixed value", () => {
    const fields = formFieldsOf({
      type: "object",
      value: {
        kind: { fieldType: { type: "literal", value: "note" }, optional: false },
        nothing: { fieldType: { type: "null" }, optional: false },
      },
    });
    expect(fields[0]).toMatchObject({ kind: "literal", fixed: "note" });
    expect(fields[1]).toMatchObject({ kind: "null" });
  });
});

describe("textOf / textsOf", () => {
  const fields = formFieldsOf(todosDocumentType);

  test("renders values as the text the controls expect", () => {
    expect(
      textsOf(fields, {
        text: "hello",
        completed: true,
        priority: 2.5,
        note: null,
        labels: ["a"],
        ownerId: "abc",
      }),
    ).toEqual({
      text: "hello",
      completed: "true",
      priority: "2.5",
      note: "",
      // Complex fields are pretty-printed so the JSON textarea is readable.
      labels: JSON.stringify(["a"], null, 2),
      ownerId: "abc",
    });
  });

  test("missing values render as empty inputs, required booleans as false", () => {
    expect(textsOf(fields, {})).toEqual({
      text: "",
      // A required boolean has no empty state, so the select starts on `false`.
      completed: "false",
      priority: "",
      note: "",
      labels: "",
      ownerId: "",
    });
  });

  test("an optional boolean can stay unset", () => {
    const optionalBoolean = formFieldsOf({
      type: "object",
      value: { done: { fieldType: { type: "boolean" }, optional: true } },
    });
    expect(textsOf(optionalBoolean, {})).toEqual({ done: "" });
  });
});

describe("textToValue", () => {
  const fields = formFieldsOf(todosDocumentType);
  const byName = new Map(fields.map((field) => [field.name, field]));

  test("parses each scalar type", () => {
    expect(textToValue(byName.get("text")!, "hi")).toBe("hi");
    expect(textToValue(byName.get("completed")!, "false")).toBe(false);
    expect(textToValue(byName.get("priority")!, "3.25")).toBe(3.25);
    expect(textToValue(byName.get("ownerId")!, " users_1 ")).toBe("users_1");
  });

  test("empty input removes an optional field", () => {
    expect(textToValue(byName.get("priority")!, "  ")).toBe(ABSENT);
  });

  test("empty input saves null for a nullable field", () => {
    expect(textToValue(byName.get("note")!, "")).toBeNull();
  });

  test("empty input keeps a required string as an empty string", () => {
    expect(textToValue(byName.get("text")!, "")).toBe("");
  });

  test("empty input fails for a required non-string field", () => {
    expect(() => textToValue(byName.get("completed")!, "")).toThrow();
  });

  test("rejects numbers that are not numbers and broken JSON", () => {
    expect(() => textToValue(byName.get("priority")!, "abc")).toThrow();
    expect(() => textToValue(byName.get("labels")!, "[1,")).toThrow();
    expect(textToValue(byName.get("labels")!, '["a","b"]')).toEqual(["a", "b"]);
  });
});

describe("documentOfTexts", () => {
  const fields = formFieldsOf(todosDocumentType);

  test("builds a document and skips absent optional fields", () => {
    const { document, errors } = documentOfTexts(fields, {
      text: "buy milk",
      completed: "true",
      priority: "",
      note: "",
      labels: '["urgent"]',
      ownerId: "",
    });
    expect(errors).toEqual({});
    expect(document).toEqual({
      text: "buy milk",
      completed: true,
      note: null,
      labels: ["urgent"],
    });
  });

  test("allowIncomplete keeps empty required fields out of the errors", () => {
    const { document, errors } = documentOfTexts(
      fields,
      { text: "", completed: "", priority: "", note: "", labels: "", ownerId: "" },
      "en",
      true,
    );
    expect(errors).toEqual({});
    // Only the nullable field is written; nothing else is invented.
    expect(document).toEqual({ text: "", note: null });
  });

  test("reports every invalid field by name", () => {
    const { document, errors } = documentOfTexts(fields, {
      text: "x",
      completed: "false",
      priority: "nope",
      labels: "{",
    });
    expect(Object.keys(errors).sort()).toEqual(["labels", "priority"]);
    expect(document).toEqual({ text: "x", completed: false, note: null });
  });
});

describe("splitDocument", () => {
  const fields = formFieldsOf(todosDocumentType);

  test("keeps keys the schema does not describe and drops system fields", () => {
    const { extras } = splitDocument(fields, {
      _id: "abc",
      _creationTime: 1,
      text: "hi",
      legacy: { kept: true },
    });
    expect(extras).toEqual({ legacy: { kept: true } });
  });
});
