/**
 * Vultro 的 Vite 插件入口：包装官方 `nitro/vite`，统一处理开发服务器读取权限。
 *
 * Nitro 开发环境会通过绝对路径直接加载自身运行时入口与依赖；工作区开启 Bun
 * `globalStore` 后，这些文件真实路径位于 `~/.bun/install/cache/links` 等工作区外
 * 目录，Vite 的 `server.fs.allow` 会拒绝读取。这里把 Nitro 包目录与 Bun 全局缓存
 * 加入白名单，业务项目的 vite.config.ts 只需导入本模块，无需感知路径细节。
 */
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nitro as nitroPlugin, type NitroPluginConfig } from "nitro/vite";
import { searchForWorkspaceRoot } from "vite";

export type { NitroPluginConfig };

/** 复用官方插件的 Vite 类型，避免不同依赖副本导致 Plugin 类型不兼容。 */
type NitroVitePlugin = ReturnType<typeof nitroPlugin>[number];

/**
 * 创建带开发环境文件访问权限的 Nitro Vite 插件数组。
 *
 * @param pluginConfig 透传给官方 `nitro/vite` 的插件配置
 * @returns 在官方插件前追加 fs 白名单插件的 Vite 插件列表
 */
export function nitro(pluginConfig?: NitroPluginConfig): NitroVitePlugin[] {
  const fsAllow: NitroVitePlugin = {
    name: "vultro:nitro-fs-allow",
    config(config) {
      const root = config.root || process.cwd();
      // 用户显式配置 allow 时保留其值；否则沿用 Vite 默认的工作区根目录。
      const allow = config.server?.fs?.allow ?? [searchForWorkspaceRoot(root)];
      // 解析 Nitro 包真实目录，覆盖包管理器把依赖放到工作区外的情况。
      const nitroDir = dirname(
        fileURLToPath(import.meta.resolve("nitro/package.json")),
      );
      // Bun 的 BUN_INSTALL 可以改写全局目录，默认是 ~/.bun。
      const bunCache = join(
        process.env.BUN_INSTALL ?? join(homedir(), ".bun"),
        "install",
        "cache",
      );
      return {
        server: { fs: { allow: [...allow, nitroDir, bunCache] } },
      };
    },
  };
  return [fsAllow, ...nitroPlugin(pluginConfig)];
}
