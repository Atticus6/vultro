import { describe, expect, test } from "bun:test";
import {
  fieldsOfValidator,
  nanosToMillis,
  parseActiveSchema,
  parseComponentModules,
} from "../src/lib/system-types";

describe("system return value parsing", () => {
  test("parseActiveSchema parses a valid schema and ignores bad tables", () => {
    const raw = JSON.stringify({
      schemaValidation: true,
      tables: [
        { tableName: "notes", documentType: { type: "object" }, indexes: [] },
        { tableName: 42, indexes: [] },
      ],
    });
    const schema = parseActiveSchema(raw);
    expect(schema?.tables).toHaveLength(1);
    expect(schema?.tables[0]?.tableName).toBe("notes");
  });

  test("parseActiveSchema returns null for non-strings / bad JSON", () => {
    expect(parseActiveSchema(undefined)).toBeNull();
    expect(parseActiveSchema("not json")).toBeNull();
    expect(parseActiveSchema(JSON.stringify({ tables: "nope" }))).toBeNull();
  });

  test("fieldsOfValidator supports the getSchemas validator shape", () => {
    const fields = fieldsOfValidator({
      type: "object",
      value: {
        text: { fieldType: { type: "string" }, optional: false },
        done: { fieldType: { type: "boolean" }, optional: true },
      },
    });
    expect(fields).toEqual(["text", "done"]);
  });

  test("fieldsOfValidator handles shapes2 Object.fields", () => {
    expect(
      fieldsOfValidator({
        type: "Object",
        fields: [
          { fieldName: "a", shape: { type: "String" } },
          { fieldName: "b", shape: { type: "Float64" } },
        ],
      }),
    ).toEqual(["a", "b"]);
  });

  test("parseComponentModules parses tuples and skips bad data", () => {
    const parsed = parseComponentModules([
      [
        null,
        [
          [
            "messages.js",
            {
              functions: [
                {
                  name: "send",
                  udfType: "Mutation",
                  visibility: { kind: "public" },
                },
              ],
            },
          ],
        ],
      ],
      ["counter", [["counter.js", { functions: [] }]]],
      "garbage",
    ]);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.component).toBeNull();
    expect(parsed[0]?.modules[0]?.module.functions[0]?.name).toBe("send");
    expect(parsed[1]?.component).toBe("counter");
  });

  test("nanosToMillis accepts bigint / number / string", () => {
    expect(nanosToMillis(1_700_000_000_000_000_000n)).toBe(1_700_000_000_000);
    expect(nanosToMillis(2_000_000)).toBe(2);
    expect(nanosToMillis("3000000")).toBe(3);
    expect(nanosToMillis(null)).toBe(0);
  });
});
