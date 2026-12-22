import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { defaultOptions } from "@vultro/cli/args";
import { generate } from "@vultro/cli/codegen";

/**
 * 首次运行（dev / build）时如果没有 convex/ 目录，就创建一个可直接运行的
 * todo-list 示例项目：schema 定义 todos 表，todos.ts 提供 list / add /
 * toggle / remove 四个函数，并运行一次 codegen 写出 _generated 文件。
 */
export interface ConvexScaffoldResult {
  /** 新创建的 convex 目录绝对路径。 */
  convexDir: string;
  /** 写入的项目文件（相对项目根目录）。 */
  files: string[];
}

/** 默认 todo schema 源码。 */
export const TODO_SCHEMA_SOURCE = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  todos: defineTable({
    text: v.string(),
    completed: v.boolean(),
  }).index("by_completed", ["completed"]),
});
`;

/** 默认 todo-list 函数源码。 */
export const TODO_FUNCTIONS_SOURCE = `import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

/** List all todos, newest first. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("todos").order("desc").collect();
  },
});

/** Add a todo. */
export const add = mutation({
  args: { text: v.string() },
  handler: async (ctx, args) => {
    const text = args.text.trim();
    if (!text) throw new Error("Todo text is required");
    return await ctx.db.insert("todos", { text, completed: false });
  },
});

/** Toggle whether a todo is complete. */
export const toggle = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) throw new Error("Todo not found");
    await ctx.db.patch(args.id, { completed: !todo.completed });
  },
});

/** Delete a todo. */
export const remove = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.id);
  },
});
`;

/** 完整 codegen 应产出的文件；仅存在 bootstrap server.js 不算生成完成。 */
const REQUIRED_GENERATED_FILES = [
  "api.d.ts",
  "api.js",
  "dataModel.d.ts",
  "server.d.ts",
  "server.js",
] as const;

/** 判断 convex/_generated 是否已包含完整 codegen 产物。 */
function hasCompleteGeneratedFiles(convexDir: string): boolean {
  const generatedDir = join(convexDir, "_generated");
  return REQUIRED_GENERATED_FILES.every((file) =>
    existsSync(join(generatedDir, file)),
  );
}

/**
 * 检查 rootDir 是否存在完整的 convex/ 与 _generated/：
 * - 不存在 convex/ 时创建 todo-list 示例并执行 codegen；
 * - convex/ 已存在但上次 codegen 未产出完整文件时补做一次 codegen；
 * - 已完成时不做任何修改，返回 null。
 */
export async function ensureConvexScaffold(
  rootDir: string,
): Promise<ConvexScaffoldResult | null> {
  const convexDir = join(rootDir, "convex");
  const created = !existsSync(convexDir);
  if (!created && hasCompleteGeneratedFiles(convexDir)) return null;

  const files = [
    { name: "schema.ts", content: TODO_SCHEMA_SOURCE },
    { name: "todos.ts", content: TODO_FUNCTIONS_SOURCE },
  ] as const;
  let createdScaffold = false;
  if (created) {
    // 先在暂存目录写完全部示例文件，再原子发布为 convex/，避免写入中断留下残缺目录。
    const stagingDir = `${convexDir}.staging-${process.pid}-${randomUUID()}`;
    try {
      mkdirSync(stagingDir, { recursive: true });
      for (const file of files) {
        writeFileSync(join(stagingDir, file.name), file.content, "utf8");
      }
      if (!existsSync(convexDir)) {
        try {
          renameSync(stagingDir, convexDir);
          createdScaffold = true;
        } catch (error) {
          // 并发启动可能已经发布了 convex/；只有目标确实不存在时才视为错误。
          if (!existsSync(convexDir)) throw error;
        }
      }
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  // 复用 CLI 的 codegen，保证首次创建的 _generated 与服务端类型、api 引用一致。
  await generate(
    {
      ...defaultOptions(),
      dir: rootDir,
      typecheck: "disable",
    },
    { refreshModules: false },
  );

  return createdScaffold
    ? {
        convexDir,
        files: files.map((file) => `convex/${file.name}`),
      }
    : null;
}
