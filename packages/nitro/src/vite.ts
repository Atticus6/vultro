/**
 * Vultro 的 Vite 插件入口：包装官方 `nitro/vite`，统一处理开发服务器读取权限。
 *
 * Nitro 开发环境会通过绝对路径直接加载自身运行时入口与依赖；工作区开启 Bun
 * `globalStore` 后，这些文件真实路径位于 `~/.bun/install/cache/links` 等工作区外
 * 目录，Vite 的 `server.fs.allow` 会拒绝读取。这里只把 Nitro 及其运行时依赖的
 * 真实包目录加入白名单，业务项目的 vite.config.ts 无需感知路径细节。
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nitro as nitroPlugin, type NitroPluginConfig } from "nitro/vite";
import { searchForWorkspaceRoot } from "vite";

export type { NitroPluginConfig };

/** 复用官方插件的 Vite 类型，避免不同依赖副本导致 Plugin 类型不兼容。 */
type NitroVitePlugin = ReturnType<typeof nitroPlugin>[number];

/** 读取包目录的 package.json；文件缺失或损坏时返回 undefined。 */
function readPackageManifest(directory: string):
  | {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    }
  | undefined {
  try {
    return JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
}

/** 从模块入口文件向上查找 node_modules 边界内最外层的 package.json 所在目录。 */
function findPackageRoot(entry: string): string | undefined {
  let directory = dirname(entry);
  let root: string | undefined;
  while (true) {
    // 双格式包可能在 dist/esm 等子目录放嵌套 package.json，取 node_modules 内最外层才是包根。
    if (existsSync(join(directory, "package.json"))) root = directory;
    if (basename(directory) === "node_modules") break;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return root;
}

/**
 * 收集 Nitro 及其运行时依赖的真实包目录。
 *
 * 只遍历 dependencies / optionalDependencies，避免把整个 Bun 全局缓存暴露给 Vite；
 * 通过 realpath 解析软链接，确保白名单路径与 Vite 实际读取的路径一致。
 */
function nitroRuntimeDirs(nitroDir: string): string[] {
  const directories = new Set<string>();
  const queue = [nitroDir];
  while (queue.length > 0) {
    const packageDir = queue.shift();
    if (!packageDir) continue;
    let realDirectory: string;
    try {
      realDirectory = realpathSync(packageDir);
    } catch {
      continue;
    }
    if (directories.has(realDirectory)) continue;
    directories.add(realDirectory);

    const manifest = readPackageManifest(realDirectory);
    if (!manifest) continue;
    const resolveFromPackage = createRequire(
      join(realDirectory, "package.json"),
    );
    const dependencies = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]);
    for (const dependency of dependencies) {
      try {
        const root = findPackageRoot(resolveFromPackage.resolve(dependency));
        if (root) queue.push(root);
      } catch {
        // 可选依赖未安装时跳过。
      }
    }
  }
  return [...directories];
}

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
      // 先转为绝对路径，保证 searchForWorkspaceRoot 的返回结果不受应用 root 影响。
      const root = resolve(config.root || process.cwd());
      // 用户显式配置 allow 时保留其值；否则沿用 Vite 默认的工作区根目录。
      const allow = config.server?.fs?.allow ?? [searchForWorkspaceRoot(root)];
      // 解析 Nitro 包真实目录，并仅放行其运行时依赖所在的包目录。
      const nitroDir = dirname(
        fileURLToPath(import.meta.resolve("nitro/package.json")),
      );
      return {
        server: {
          fs: { allow: [...allow, ...nitroRuntimeDirs(nitroDir)] },
        },
      };
    },
  };
  return [fsAllow, ...nitroPlugin(pluginConfig)];
}
