/**
 * Vultro 的 Vite 插件入口：包装官方 `nitro/vite`，统一处理开发服务器读取权限。
 *
 * Nitro 开发环境会通过绝对路径直接加载自身运行时入口与依赖；工作区开启 Bun
 * `globalStore` 后，这些文件真实路径位于 `~/.bun/install/cache/links` 等工作区外
 * 目录，Vite 的 `server.fs.allow` 会拒绝读取。这里只把 Nitro 及其运行时依赖的
 * 真实包目录加入白名单，业务项目的 vite.config.ts 无需感知路径细节。
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nitro as nitroPlugin, type NitroPluginConfig } from "nitro/vite";
import { searchForWorkspaceRoot } from "vite";

// 标记包装版 Vite 插件已加载，Nitro 模块据此把默认地址延后到 configResolved 注入。
process.env.VULTRO_NITRO_VITE = "1";

export type { NitroPluginConfig };

/** 复用官方插件的 Vite 类型，避免不同依赖副本导致 Plugin 类型不兼容。 */
type NitroVitePlugin = ReturnType<typeof nitroPlugin>[number];

/** 读取包目录的 package.json；文件缺失或损坏时返回 undefined。 */
function readPackageManifest(directory: string):
  | {
      name?: string;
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

/** 按包名从模块入口向上定位真正的包根，兼容嵌套 package.json 与工作区软链接。 */
function findPackageRoot(
  entry: string,
  packageName: string,
): string | undefined {
  let directory = dirname(entry);
  let namedRoot: string | undefined;
  let boundaryRoot: string | undefined;
  let stoppedAtNodeModules = false;
  while (true) {
    if (existsSync(join(directory, "package.json"))) {
      const manifest = readPackageManifest(directory);
      // 双格式包可能在 dist/esm 等子目录放嵌套 package.json，持续向上取最外层匹配项。
      if (manifest?.name === packageName) namedRoot = directory;
      boundaryRoot = directory;
    }
    if (basename(directory) === "node_modules") {
      stoppedAtNodeModules = true;
      break;
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  // 工作区外无匹配包名时不能回退到主目录等外层目录，避免白名单放行过大路径。
  return namedRoot ?? (stoppedAtNodeModules ? boundaryRoot : undefined);
}

/** 按 Node 解析路径手动定位依赖包目录，兼容仅导出 import 条件的纯 ESM 包。 */
function resolveDependencyDirectory(
  packageDir: string,
  dependency: string,
): string | undefined {
  let search = packageDir;
  while (true) {
    const nodeModules =
      basename(search) === "node_modules"
        ? search
        : join(search, "node_modules");
    const candidate = join(nodeModules, dependency);
    if (existsSync(join(candidate, "package.json"))) {
      try {
        return realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
    const parent = dirname(search);
    if (parent === search) return undefined;
    search = parent;
  }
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
    const dependencies = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]);
    for (const dependency of dependencies) {
      // 手动遍历 node_modules，避免 createRequire().resolve 拒绝仅 exports.import 的包。
      const root = resolveDependencyDirectory(realDirectory, dependency);
      if (root) queue.push(root);
    }
  }
  return [...directories];
}

/** 解析模块入口并定位其真实包目录；解析失败时跳过。 */
function resolvePackageDirectory(
  entryFile: string,
  packageName: string,
): string | undefined {
  try {
    const root = findPackageRoot(entryFile, packageName);
    return root ? realpathSync(root) : undefined;
  } catch {
    return undefined;
  }
}

/** 解析当前运行的模块包目录；解析失败时忽略，避免阻断插件加载。 */
function resolveSpecifierPackage(
  specifier: string,
  packageName: string,
): string | undefined {
  try {
    return resolvePackageDirectory(
      fileURLToPath(import.meta.resolve(specifier)),
      packageName,
    );
  } catch {
    return undefined;
  }
}

/** 收集 Vultro 适配器运行时自身的包目录，覆盖 Bun globalStore 的工作区外安装。 */
function vultroRuntimeDirs(): string[] {
  const coreDir = resolveSpecifierPackage("@vultro/core", "@vultro/core");
  const candidates = [
    resolvePackageDirectory(fileURLToPath(import.meta.url), "@vultro/nitro"),
    resolveSpecifierPackage("@vultro/cli/nitro-shared/state", "@vultro/cli"),
    coreDir,
    // runtime/server.ts 直接导出调用 runQuery 等 helper，会加载 convex/server。
    resolveSpecifierPackage("convex/server", "convex"),
  ];
  const directories = new Set(
    candidates.filter((dir): dir is string => Boolean(dir)),
  );
  // Core 运行时还会导入自身声明的依赖（convex / hono / jose 等），一并收集。
  if (coreDir) {
    for (const directory of nitroRuntimeDirs(coreDir))
      directories.add(directory);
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
    // 只约束钩子实际读取的字段，避免 Nitro 和应用解析到不同 Vite 实例时类型冲突。
    config(config: { root?: string; server?: { fs?: { allow?: string[] } } }) {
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
          fs: {
            allow: [
              ...new Set([
                ...allow,
                ...nitroRuntimeDirs(nitroDir),
                ...vultroRuntimeDirs(),
              ]),
            ],
          },
        },
      };
    },
    configResolved(config: { env: Record<string, unknown> }) {
      // Nitro 在 `nitro:init` 的 config 钩子中执行模块 setup；Vite 会在所有
      // config 钩子完成后才调用 configResolved，因此此时默认值已经写入环境变量。
      const fallback = process.env.VULTRO_CONVEX_URL_DEFAULT;
      if (!fallback) return;
      // config.env 已合并 .env 文件与进程环境，仅在用户未显式配置时补默认值。
      const env = config.env;
      if (!env.VITE_CONVEX_URL) env.VITE_CONVEX_URL = fallback;
    },
  };
  return [fsAllow, ...nitroPlugin(pluginConfig)];
}
