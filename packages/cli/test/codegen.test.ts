import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generate } from "../src/codegen.ts";
import { validatorToTs } from "../src/codegen-content.ts";
import { ProjectError } from "../src/project.ts";
import {
  cleanupTempProjects,
  createTempProject,
  testOptions,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

afterEach(() => {
  cleanupTempProjects();
});

function readGenerated(rootDir: string, file: string): string {
  return readFileSync(join(rootDir, "convex/_generated", file), "utf8");
}

describe("vultro codegen", () => {
  test("首次生成 API / DataModel / builder，第二次运行全部 unchanged", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const first = await generate(
      testOptions(rootDir, { command: "codegen", typecheck: "disable" }),
    );

    expect(first.files.map((file) => file.status)).toEqual([
      "created",
      "created",
      "created",
      "created",
      "created",
      "created",
    ]);

    const apiDts = readGenerated(rootDir, "api.d.ts");
    expect(apiDts).toContain("vultro-codegen: inference-api");
    expect(apiDts).toContain("ApiFromModules");
    expect(apiDts).toContain('"messages": Pick<typeof messages, "list" | "send">');
    expect(apiDts).toContain('"admin/users": Pick<typeof admin_users, "count">');

    const dataModel = readGenerated(rootDir, "dataModel.d.ts");
    expect(dataModel).toContain("DataModelFromSchemaDefinition");
    expect(dataModel).toContain('import type schema from "../schema.js"');

    const serverJs = readGenerated(rootDir, "server.js");
    expect(serverJs).toContain('from "@vultro/core"');
    expect(serverJs).toContain("defineSchema, defineTable");

    const second = await generate(
      testOptions(rootDir, { command: "codegen", typecheck: "disable" }),
    );
    expect(second.files.every((file) => file.status === "unchanged")).toBe(true);
  });

  test("--static-api 生成显式模块树，嵌套目录结构正确", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    await generate(
      testOptions(rootDir, {
        command: "codegen",
        typecheck: "disable",
        staticApi: true,
      }),
    );

    const apiDts = readGenerated(rootDir, "api.d.ts");
    expect(apiDts).toContain("vultro-codegen: static-api");
    expect(apiDts).toContain("type ModuleApi<Module extends Record<string, object>>");
    expect(apiDts).toContain("admin: {");
    expect(apiDts).toContain('users: ModuleApi<Pick<typeof admin_users, "count">>;');
    expect(apiDts).toContain(
      'messages: ModuleApi<Pick<typeof messages, "list" | "send">>;',
    );
    // 显式树不应该再使用全局 ApiFromModules<{...}> 推导。
    expect(apiDts).not.toContain("declare const fullApi: ApiFromModules<");
  });

  test("--static-data-model 从 schema 生成字段、可选字段、索引和字段路径", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    await generate(
      testOptions(rootDir, {
        command: "codegen",
        typecheck: "disable",
        staticDataModel: true,
      }),
    );

    const dataModel = readGenerated(rootDir, "dataModel.d.ts");
    expect(dataModel).toContain("vultro-codegen: static-data-model");
    expect(dataModel).toContain("export type DataModel = {");
    expect(dataModel).toContain('_id: GenericId<"messages">;');
    expect(dataModel).toContain("body: string;");
    expect(dataModel).toContain("author?: string;");
    expect(dataModel).toContain('by_body: ["body"];');
    expect(dataModel).toContain('by_creation_time: ["_creationTime"];');
    expect(dataModel).toContain(
      'fieldPaths: "_id" | "_creationTime" | "author" | "body";',
    );
  });

  test("validatorToTs 覆盖基础类型、对象、数组、联合与可选字段", () => {
    expect(validatorToTs({ kind: "string" })).toBe("string");
    expect(validatorToTs({ kind: "float64" })).toBe("number");
    expect(validatorToTs({ kind: "int64" })).toBe("bigint");
    expect(validatorToTs({ kind: "boolean" })).toBe("boolean");
    expect(validatorToTs({ kind: "bytes" })).toBe("ArrayBuffer");
    expect(validatorToTs({ kind: "null" })).toBe("null");
    expect(validatorToTs({ kind: "id", tableName: "todos" })).toBe(
      'GenericId<"todos">',
    );
    expect(validatorToTs({ kind: "literal", value: "ok" })).toBe('"ok"');
    expect(
      validatorToTs({
        kind: "array",
        element: { kind: "float64" },
      }),
    ).toBe("Array<number>");
    expect(
      validatorToTs({
        kind: "object",
        fields: {
          name: { kind: "string" },
          age: { kind: "float64", isOptional: "optional" },
        },
      }),
    ).toBe("{ name: string; age?: number }");
    expect(
      validatorToTs({
        kind: "union",
        members: [{ kind: "string" }, { kind: "null" }],
      }),
    ).toBe("string | null");
    expect(
      validatorToTs({
        kind: "record",
        key: { kind: "string" },
        value: { kind: "float64" },
      }),
    ).toBe("Record<string, number>");
  });

  test("支持具名 schema 导出", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/schema.ts",
      `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const schema = defineSchema({
  messages: defineTable({ body: v.string() }),
});
`,
    );

    await generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" }));

    expect(readGenerated(rootDir, "dataModel.d.ts")).toContain(
      'import type { schema } from "../schema.js";',
    );
  });

  test("缺少 schema 时给出明确错误", async () => {
    const rootDir = createTempProject();
    writeProjectFile(
      rootDir,
      "convex/messages.ts",
      `import { query } from "./_generated/server";
export const list = query({ args: {}, handler: async () => [] });
`,
    );

    await expect(
      generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" })),
    ).rejects.toBeInstanceOf(ProjectError);
  });

  test("模块加载失败时拒绝生成，并带上相对路径", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/broken.ts",
      `import "./definitely-not-installed";
export const value = 1;
`,
    );

    try {
      await generate(
        testOptions(rootDir, { command: "codegen", typecheck: "disable" }),
      );
      throw new Error("expected generate to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectError);
      expect((error as Error).message).toContain("convex/broken.ts");
    }
  });

  test("生成文件只做内容比较，不因 mtime 变化而重写", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    await generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" }));

    const apiPath = join(rootDir, "convex/_generated/api.d.ts");
    const original = readFileSync(apiPath, "utf8");
    writeFileSync(apiPath, `${original}\n`, "utf8");

    const result = await generate(
      testOptions(rootDir, { command: "codegen", typecheck: "disable" }),
    );

    expect(result.files.find((file) => file.fileName === "api.d.ts")?.status).toBe(
      "updated",
    );
    expect(readFileSync(apiPath, "utf8")).toBe(original);
  });

  test("auth.config.ts 不会被当作函数模块加载", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/auth.config.ts",
      'throw new Error("auth.config 不应在 codegen 时执行");\n',
    );

    const result = await generate(
      testOptions(rootDir, { command: "codegen", typecheck: "disable" }),
    );
    expect(result.files.length).toBeGreaterThan(0);
    const apiDts = readGenerated(rootDir, "api.d.ts");
    expect(apiDts).not.toContain("auth.config");
  });
});
