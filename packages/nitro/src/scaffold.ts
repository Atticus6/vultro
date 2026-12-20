import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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

/** 列出全部待办，最新的在前。 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("todos").order("desc").collect();
  },
});

/** 新增一条待办。 */
export const add = mutation({
  args: { text: v.string() },
  handler: async (ctx, args) => {
    const text = args.text.trim();
    if (!text) throw new Error("Todo text is required");
    return await ctx.db.insert("todos", { text, completed: false });
  },
});

/** 切换一条待办的完成状态。 */
export const toggle = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) throw new Error("Todo not found");
    await ctx.db.patch(args.id, { completed: !todo.completed });
  },
});

/** 删除一条待办。 */
export const remove = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.id);
  },
});
`;

/**
 * 检查 rootDir 是否存在 convex/，不存在时创建 todo-list 示例并生成
 * convex/_generated/。已存在时不做任何修改，返回 null。
 */
export async function ensureConvexScaffold(
  rootDir: string,
): Promise<ConvexScaffoldResult | null> {
  const convexDir = join(rootDir, "convex");
  if (existsSync(convexDir)) return null;

  mkdirSync(convexDir, { recursive: true });
  const files = [
    { name: "schema.ts", content: TODO_SCHEMA_SOURCE },
    { name: "todos.ts", content: TODO_FUNCTIONS_SOURCE },
  ] as const;
  for (const file of files) {
    writeFileSync(join(convexDir, file.name), file.content, "utf8");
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

  return {
    convexDir,
    files: files.map((file) => `convex/${file.name}`),
  };
}
