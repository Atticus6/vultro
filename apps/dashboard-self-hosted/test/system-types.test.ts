import { describe, expect, test } from "bun:test";
import {
  fieldsOfValidator,
  nanosToMillis,
  parseActiveSchema,
  parseComponentModules,
} from "../src/lib/system-types";

describe("system 返回值解析", () => {
  test("parseActiveSchema 解析合法 schema 并忽略坏表", () => {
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

  test("parseActiveSchema 对非字符串 / 坏 JSON 返回 null", () => {
    expect(parseActiveSchema(undefined)).toBeNull();
    expect(parseActiveSchema("not json")).toBeNull();
    expect(parseActiveSchema(JSON.stringify({ tables: "nope" }))).toBeNull();
  });

  test("fieldsOfValidator 支持 getSchemas 的 validator 形状", () => {
    const fields = fieldsOfValidator({
      type: "object",
      value: {
        text: { fieldType: { type: "string" }, optional: false },
        done: { fieldType: { type: "boolean" }, optional: true },
      },
    });
    expect(fields).toEqual(["text", "done"]);
  });

  test("fieldsOfValidator 兼容 shapes2 的 Object.fields", () => {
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

  test("parseComponentModules 解析元组并跳过坏数据", () => {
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

  test("nanosToMillis 兼容 bigint / number / 字符串", () => {
    expect(nanosToMillis(1_700_000_000_000_000_000n)).toBe(1_700_000_000_000);
    expect(nanosToMillis(2_000_000)).toBe(2);
    expect(nanosToMillis("3000000")).toBe(3);
    expect(nanosToMillis(null)).toBe(0);
  });
});
