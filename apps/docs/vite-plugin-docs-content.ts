/**
 * 文档内容 Vite 插件。
 *
 * 开发时监听 `content/`，Markdown 或导航配置变化后重新生成
 * `src/generated/docs.json` 并触发整页刷新；构建时在 `buildStart` 里先生成
 * 一次，保证 SSG 和客户端拿到的内容一致。
 *
 * 生成器本身（marked / Shiki）体积较大，所以这里用动态 import，避免每次
 * 启动 Vite 都把高亮器加载进配置进程。
 */

import { join } from "node:path";
import type { Plugin, ViteDevServer } from "vite";

function debounce(callback: () => void, delay: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(callback, delay);
  };
}

export function docsContentPlugin(): Plugin {
  const root = process.cwd();
  const contentDir = join(root, "content");

  let generate: (() => Promise<unknown>) | undefined;

  async function run(): Promise<void> {
    generate ??= (await import("./scripts/content.ts")).generateDocsContent;
    await generate();
  }

  return {
    name: "vultro:docs-content",
    async buildStart() {
      await run();
    },
    configureServer(server: ViteDevServer) {
      server.watcher.add(contentDir);

      const regenerate = debounce(() => {
        void run()
          .then(() => {
            server.ws.send({ type: "full-reload" });
          })
          .catch((error: unknown) => {
            server.config.logger.error(
              `[vultro:docs-content] 内容生成失败：${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
      }, 80);

      const onChange = (file: string) => {
        if (file.startsWith(contentDir)) regenerate();
      };

      server.watcher.on("add", onChange);
      server.watcher.on("change", onChange);
      server.watcher.on("unlink", onChange);
    },
  };
}
