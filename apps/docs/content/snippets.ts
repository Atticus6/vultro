/**
 * 首页代码示例。
 *
 * 这些片段在构建时交给 Shiki 高亮，然后作为 HTML 放进
 * `src/generated/docs.json`。这样首页既能保持漂亮的代码配色，又不需要把
 * 语法高亮器打进客户端 bundle。
 */
export interface HomeSnippet {
  label: string;
  lang: string;
  code: string;
}

export const homeSnippets: HomeSnippet[] = [
  {
    label: "业务函数",
    lang: "ts",
    code: `// convex/todos.ts —— 和 Convex 完全一致的写法
import { query, mutation } from "./_generated/server";
import { v } from "convex/values";

export const list = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("todos").collect();
  },
});

export const add = mutation({
  args: { text: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.insert("todos", {
      text: args.text,
      completed: false,
    });
  },
});`,
  },
  {
    label: "vultro.config.ts",
    lang: "ts",
    code: `import { defineConfig } from "@vultro/core/config";

export default defineConfig({
  convexDir: "convex",
  runtime: "bun",
  prefix: "/v1",
  bun: {
    port: 3000,
    dataDir: ".vultro",
  },
});`,
  },
  {
    label: "启动",
    lang: "bash",
    code: `# 本地开发（Vite 前端 + 选中的后端运行时）
bun run dev

# 生产构建
bun run build
bun dist/server/index.js`,
  },
];
