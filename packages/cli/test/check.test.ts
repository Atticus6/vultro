import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { collectCheckReport, detectCodegenMode } from "../src/check.ts";
import { generate } from "../src/codegen.ts";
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

async function generateStandard(rootDir: string): Promise<void> {
  await generate(
    testOptions(rootDir, { command: "codegen", typecheck: "disable" }),
  );
}

describe("vultro check", () => {
  test("标准项目全部检查通过", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    await generateStandard(rootDir);

    const report = await collectCheckReport(testOptions(rootDir));

    expect(report.contractVersion).toBe(1);
    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => check.id)).toEqual([
      "project",
      "modules",
      "schema",
      "codegen",
      "advisories",
      "typecheck",
    ]);
    expect(report.checks.find((check) => check.id === "schema")?.detail).toContain(
      "2 张表，6 个索引",
    );
    expect(report.checks.find((check) => check.id === "codegen")?.status).toBe("ok");
  });

  test("生成文件过期时失败，--fix 可以重新生成", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    await generateStandard(rootDir);

    const apiPath = join(rootDir, "convex/_generated/api.d.ts");
    appendFileSync(apiPath, "\n// stale\n", "utf8");

    const stale = await collectCheckReport(testOptions(rootDir));
    const codegenCheck = stale.checks.find((check) => check.id === "codegen");
    expect(stale.ok).toBe(false);
    expect(codegenCheck?.status).toBe("fail");
    expect(codegenCheck?.fixable).toBe(true);
    expect(codegenCheck?.diagnostics?.join("\n")).toContain("api.d.ts");

    const fixed = await collectCheckReport(testOptions(rootDir, { fix: true }));
    expect(fixed.ok).toBe(true);
    expect(readFileSync(apiPath, "utf8")).not.toContain("// stale");
  });

  test("索引引用不存在的字段时 schema 检查失败", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/schema.ts",
      `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    body: v.string(),
  }).index("by_name", ["nmae"]),
});
`,
    );
    await generateStandard(rootDir);

    const report = await collectCheckReport(testOptions(rootDir));
    const schemaCheck = report.checks.find((check) => check.id === "schema");
    expect(report.ok).toBe(false);
    expect(schemaCheck?.status).toBe("fail");
    expect(schemaCheck?.diagnostics?.join("\n")).toContain('"nmae"');
  });

  test("检测到 @concavejs 依赖时直接失败", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/helper.ts",
      `import type { Forbidden } from "@concavejs/test";

export const forbidden: Forbidden | null = null;
`,
    );
    await generateStandard(rootDir);

    const report = await collectCheckReport(testOptions(rootDir));
    const advisory = report.checks.find((check) => check.id === "advisories");
    expect(report.ok).toBe(false);
    expect(advisory?.status).toBe("fail");
    expect(advisory?.diagnostics?.join("\n")).toContain("@concavejs");
  });

  test("httpAction 产生警告，--strict 时视为失败", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/http.ts",
      `import { httpAction } from "./_generated/server";

export const handler = httpAction(async () => new Response("ok"));
`,
    );
    await generateStandard(rootDir);

    const normal = await collectCheckReport(testOptions(rootDir));
    const advisory = normal.checks.find((check) => check.id === "advisories");
    expect(normal.ok).toBe(true);
    expect(advisory?.status).toBe("warn");
    expect(advisory?.diagnostics?.join("\n")).toContain("httpAction");

    const strict = await collectCheckReport(testOptions(rootDir, { strict: true }));
    expect(strict.ok).toBe(false);
    expect(strict.summary.errors).toBe(0);
    expect(strict.summary.warnings).toBeGreaterThan(0);
  });

  test("模块加载失败时报告具体文件，codegen 检查跳过", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    await generateStandard(rootDir);
    writeProjectFile(
      rootDir,
      "convex/broken.ts",
      `import "./definitely-not-installed";
export const value = 1;
`,
    );

    const report = await collectCheckReport(testOptions(rootDir));
    const modules = report.checks.find((check) => check.id === "modules");
    const codegen = report.checks.find((check) => check.id === "codegen");

    expect(report.ok).toBe(false);
    expect(modules?.status).toBe("fail");
    expect(modules?.diagnostics?.join("\n")).toContain("convex/broken.ts");
    expect(codegen?.status).toBe("skip");
  });

  test("模块路径同时是文件与目录时失败", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    await generateStandard(rootDir);
    writeProjectFile(
      rootDir,
      "convex/admin.ts",
      `import { query } from "./_generated/server";
export const count = query({ args: {}, handler: async () => 0 });
`,
    );

    const report = await collectCheckReport(testOptions(rootDir));
    const modules = report.checks.find((check) => check.id === "modules");
    expect(report.ok).toBe(false);
    expect(modules?.status).toBe("fail");
    expect(modules?.diagnostics?.join("\n")).toContain("冲突");
  });

  test("能根据生成文件识别 static codegen 模式", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    await generate(
      testOptions(rootDir, {
        command: "codegen",
        typecheck: "disable",
        staticApi: true,
        staticDataModel: true,
      }),
    );

    expect(detectCodegenMode(join(rootDir, "convex"))).toEqual({
      staticApi: true,
      staticDataModel: true,
    });

    const report = await collectCheckReport(testOptions(rootDir));
    expect(report.checks.find((check) => check.id === "codegen")?.status).toBe("ok");
  });

  test("删除生成文件后 check --fix 会重新创建", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    await generateStandard(rootDir);

    const apiPath = join(rootDir, "convex/_generated/api.d.ts");
    rmSync(apiPath);

    const stale = await collectCheckReport(testOptions(rootDir));
    expect(stale.checks.find((check) => check.id === "codegen")?.status).toBe(
      "fail",
    );

    const fixed = await collectCheckReport(testOptions(rootDir, { fix: true }));
    expect(fixed.ok).toBe(true);
    expect(readFileSync(apiPath, "utf8")).toContain("ApiFromModules");
  });
});

describe("vultro check: search index", () => {
  test("校验 searchField / filterFields 并计入索引数", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/schema.ts",
      `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    body: v.string(),
    author: v.optional(v.string()),
  })
    .index("by_body", ["body"])
    .searchIndex("search_body", {
      searchField: "body",
      filterFields: ["author"],
    }),
  todos: defineTable({
    text: v.string(),
    completed: v.boolean(),
    createdAt: v.number(),
  }).index("by_createdAt", ["createdAt"]),
});
`,
    );
    await generateStandard(rootDir);
    const report = await collectCheckReport(testOptions(rootDir));
    expect(report.ok).toBe(true);
    expect(report.checks.find((check) => check.id === "schema")?.detail).toContain(
      "2 张表，7 个索引",
    );
  });

  test("不存在的 filterFields 会让 schema 检查失败", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/schema.ts",
      `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    body: v.string(),
  }).searchIndex("search_body", {
    searchField: "body",
    filterFields: ["missing"],
  }),
  todos: defineTable({
    text: v.string(),
  }),
});
`,
    );
    await generateStandard(rootDir);
    const report = await collectCheckReport(testOptions(rootDir));
    const schemaCheck = report.checks.find((check) => check.id === "schema");
    expect(report.ok).toBe(false);
    expect(schemaCheck?.status).toBe("fail");
    expect(schemaCheck?.diagnostics?.join("\n")).toContain(
      '过滤字段 "missing" 不存在',
    );
  });
});

describe("vultro check: vector index", () => {
  test("校验 vectorField / dimensions / filterFields", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/schema.ts",
      `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    body: v.string(),
    embedding: v.array(v.number()),
  }).vectorIndex("by_embedding", {
    vectorField: "embedding",
    dimensions: 3,
  }),
  todos: defineTable({ text: v.string() }),
});
`,
    );
    await generateStandard(rootDir);
    const report = await collectCheckReport(testOptions(rootDir));
    expect(report.ok).toBe(true);
    expect(report.checks.find((check) => check.id === "schema")?.detail).toContain(
      "2 张表，5 个索引",
    );
  });

  test("不存在的 vectorField 会让 schema 检查失败", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/schema.ts",
      `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    body: v.string(),
  }).vectorIndex("by_embedding", {
    vectorField: "missing",
    dimensions: 3,
  }),
  todos: defineTable({ text: v.string() }),
});
`,
    );
    await generateStandard(rootDir);
    const report = await collectCheckReport(testOptions(rootDir));
    const schemaCheck = report.checks.find((check) => check.id === "schema");
    expect(report.ok).toBe(false);
    expect(schemaCheck?.status).toBe("fail");
    expect(schemaCheck?.diagnostics?.join("\n")).toContain(
      '引用了不存在的字段 "missing"',
    );
  });
});
