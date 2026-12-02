import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 集成测试辅助：在 `packages/vite-plugin/.tmp` 下创建临时 Convex 项目。
 *
 * 放在仓库内部而不是系统临时目录，是因为用户模块会 import
 * `convex/values` 与 `@vultro/core`；Bun 需要从临时项目向上找到仓库根目录
 * 的 `node_modules`，否则 codegen 子进程会加载失败。
 */

const TMP_ROOT = join(import.meta.dir, "../.tmp");

const created: string[] = [];

/** 创建一个包含 `convex/` 的空临时项目。 */
export function createTempProject(): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  const directory = mkdtempSync(join(TMP_ROOT, "project-"));
  mkdirSync(join(directory, "convex"), { recursive: true });
  created.push(directory);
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

/** 清理本测试文件创建的临时项目。 */
export function cleanupTempProjects(): void {
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** 标准 fixture：一张表 + 一个函数模块。 */
export function writeStandardProject(rootDir: string): void {
  writeProjectFile(
    rootDir,
    "convex/schema.ts",
    `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    body: v.string(),
  }).index("by_body", ["body"]),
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
}
