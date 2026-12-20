import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "nitro";

/**
 * dashboard-self-hosted 的 Nitro 配置：使用 Cloudflare Workers 预设构建 Vite SPA。
 *
 * - Vite 负责客户端资源与 index.html，Nitro 把静态文件与 Worker 入口输出到 `.output/`；
 * - Nitro 的默认 renderer 对未命中的路径回退到 index.html，保留 TanStack Router 的 history 路由；
 * - Worker 名称与 dashboard-embedded.vultro.app 的 fetch route 沿用原 cloudflare.config.ts，
 *   避免与托管控制台的 vultro-dashboard-web Worker 互相覆盖；
 * - 构建完成后由内置模块把 @vultro/devtools 打包成单个 `.output/public/devtools.js`；
 * - 部署时由 `bun run deploy` 调用 Wrangler，并读取 `.output/server/wrangler.json`。
 */
export default defineConfig({
  modules: [
    {
      // 把 @vultro/devtools 打包成单个 ESM 文件 devtools.js，供其他站点跨域加载。
      // client.ts 及其引入的 i18n 文案全部内联进同一个文件，不生成额外 chunk。
      name: "vultro-devtools",
      setup(nitro) {
        nitro.hooks.hook("compiled", async () => {
          // 从工作区依赖解析入口，避免硬编码仓库绝对路径；开发模式下也会指向源码。
          const entry = fileURLToPath(import.meta.resolve("@vultro/devtools/client"));
          const result = await Bun.build({
            entrypoints: [entry],
            target: "browser",
            format: "esm",
            minify: true,
            sourcemap: "none",
          });
          if (!result.success) {
            for (const log of result.logs) console.error(log);
            throw new Error("Failed to bundle @vultro/devtools/client for browser");
          }
          // 要求恰好一个入口产物，确保 devtools 不会拆成多个运行时请求的 JS 文件。
          if (result.outputs.length !== 1) {
            throw new Error(
              `Expected exactly one devtools bundle, got ${result.outputs.length}`,
            );
          }
          const bundle = result.outputs[0];
          if (!bundle) throw new Error("Missing devtools bundle output");
          const outputPath = resolve(nitro.options.output.publicDir, "devtools.js");
          await mkdir(dirname(outputPath), { recursive: true });
          await writeFile(outputPath, await bundle.text());
        });
      },
    },
  ],
  preset: "cloudflare-module",
  // 固定兼容日期，保证本地 Miniflare、构建产物与线上使用同一套 Workers API 行为。
  compatibilityDate: "2026-12-08",
  // Vite 产出的带 hash 静态资源使用缓存；入口 HTML 不套用此规则。
  routeRules: {
    "/assets/**": {
      headers: { "cache-control": "public, max-age=0, s-maxage=86400" },
    },
    // DevTools 供任意站点跨域加载，固定 URL 需要每次重新验证缓存。
    "/devtools.js": {
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=0, must-revalidate",
      },
    },
  },
  cloudflare: {
    wrangler: {
      // Worker 名称同时决定 workers.dev 子域与控制台中的标识，需与托管控制台区分。
      name: "vultro-dashboard-self-hosted",
      // Nitro 的 Worker 运行时会引用 process / Buffer 等 Node 兼容接口。
      compatibility_flags: ["nodejs_compat"],
      // 用 Worker route 而不是 custom domain，保留由灰色云 CNAME 解析到优选 IP 的能力。
      routes: [
        {
          pattern: "dashboard-embedded.vultro.app/*",
          zone_name: "vultro.app",
        },
      ],
    },
  },
});
