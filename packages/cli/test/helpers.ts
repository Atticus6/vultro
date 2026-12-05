import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultOptions, type CliOptions } from "../src/args.ts";

/**
 * 测试辅助：在 `packages/cli/.tmp` 下创建临时 Convex 项目。
 *
 * 放在仓库内部而不是系统临时目录，是因为用户模块会 import
 * `convex/values` 和 `@vultro/core`；Bun 需要从临时项目向上找到
 * 仓库根目录的 node_modules。
 */

const TMP_ROOT = join(import.meta.dir, "../.tmp");

const created: string[] = [];

/** 创建一个空的临时目录（由 cleanupTempProjects 统一清理）。 */
export function createTempDir(): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  const directory = mkdtempSync(join(TMP_ROOT, "dir-"));
  created.push(directory);
  return directory;
}

/** 创建一个空的临时项目目录（已包含 convex/）。 */
export function createTempProject(): string {
  const directory = createTempDir();
  mkdirSync(join(directory, "convex"), { recursive: true });
  return directory;
}

/** 写入相对项目根目录的文件，自动创建父目录。 */
export function writeProjectFile(
  rootDir: string,
  relativePath: string,
  content: string,
): void {
  const target = join(rootDir, relativePath);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, content, "utf8");
}

/** 清理本测试文件创建的所有临时项目。 */
export function cleanupTempProjects(): void {
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** 标准 fixture：2 张表 + 3 个函数模块（含嵌套目录与 internal 函数）。 */
export function writeStandardProject(rootDir: string): void {
  writeProjectFile(
    rootDir,
    "package.json",
    JSON.stringify(
      {
        name: "fixture",
        private: true,
        dependencies: { convex: "^1.49.0", "@vultro/core": "workspace:*" },
      },
      null,
      2,
    ),
  );

  writeProjectFile(
    rootDir,
    "convex/schema.ts",
    `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    body: v.string(),
    author: v.optional(v.string()),
  }).index("by_body", ["body"]),
  todos: defineTable({
    text: v.string(),
    completed: v.boolean(),
    createdAt: v.number(),
  }).index("by_createdAt", ["createdAt"]),
});
`,
  );

  writeProjectFile(
    rootDir,
    "convex/messages.ts",
    `import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

export const send = mutation({
  args: { body: v.string() },
  handler: async (ctx, args) => ctx.db.insert("messages", { body: args.body }),
});

export const list = query({
  args: {},
  handler: async (ctx) => ctx.db.query("messages").collect(),
});
`,
  );

  writeProjectFile(
    rootDir,
    "convex/admin/users.ts",
    `import { query } from "../_generated/server";

export const count = query({
  args: {},
  handler: async () => 0,
});
`,
  );

  writeProjectFile(
    rootDir,
    "convex/e2e.ts",
    `import { internalMutation, internalQuery } from "./_generated/server";

export const secret = internalQuery({
  args: {},
  handler: async (ctx) => ctx.db.query("messages").collect(),
});

export const seed = internalMutation({
  args: {},
  handler: async (ctx) => ctx.db.insert("messages", { body: "seed" }),
});
`,
  );
}

/** 构造测试用 CLI 参数；默认关闭类型检查以保持测试快速。 */
export function testOptions(
  dir: string,
  overrides: Partial<CliOptions> = {},
): CliOptions {
  return {
    ...defaultOptions(),
    command: "check",
    dir,
    typecheck: "disable",
    ...overrides,
  };
}
