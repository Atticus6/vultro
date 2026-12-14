/**
 * ============================================================================
 * 工具链配置探测（`@vultro/core/config`）
 * ============================================================================
 *
 * 这里放「读取项目依赖、判断工具链版本」这类只在 CLI / 构建期使用的逻辑。
 * 运行时不依赖本文件，所以可以使用 Node 内置模块。
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** 支持的部署运行时；当前生产目标只有 Cloudflare。 */
export type VultroRuntime = "cloudflare" | "bun" | "node";

/** `vultro.config.ts` 的构建段。 */
export interface VultroBuildConfig {
  outDir?: string;
  minify?: boolean;
  sourcemap?: boolean;
  budget?: Record<string, number>;
}

/** Cloudflare 自托管 Worker 配置。 */
export interface VultroCloudflareConfig {
  workerName?: string;
  compatibilityDate?: string;
  r2Bucket?: string;
  worker?: {
    name?: string;
    compatibilityDate?: string;
    assets?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

/**
 * `vultro.config.ts` 的配置形状。
 *
 * `defineConfig` 只做类型收窄和原样返回，真正的校验在 CLI 读取配置时完成；
 * 这样配置文件可以被编辑器补全，也可以在测试里直接引用。
 */
export interface VultroConfig {
  /** `convex/` 目录名，默认 `convex`。 */
  convexDir?: string;
  /** 部署运行时；当前默认 `cloudflare`。 */
  runtime?: VultroRuntime;
  /** HTTP API 前缀，默认 `/_vultro`。 */
  prefix?: string;
  /** dev tools 开关。 */
  devtools?: boolean | Record<string, unknown>;
  build?: VultroBuildConfig;
  cloudflare?: VultroCloudflareConfig;
  /** 旧的本地运行时配置，保留类型兼容。 */
  bun?: Record<string, unknown>;
  node?: Record<string, unknown>;
}

/**
 * 定义 `vultro.config.ts`。
 *
 * 运行时不转换配置；它只是让 `export default defineConfig({ ... })` 获得类型
 * 提示和字段校验。
 */
export function defineConfig(config: VultroConfig): VultroConfig {
  return config;
}

/** 支持的 Cloudflare Vite 插件主版本。 */
export type CloudflarePluginMajor = 1 | 2;

/**
 * 探测项目里安装的 `@cloudflare/vite-plugin` 主版本。
 *
 * v1 输出 wrangler 配置（用 `wrangler deploy` 部署），v2 输出 Build Output
 * （用 `cf deploy` 部署），所以 `vultro deploy` 需要按主版本切换命令。
 *
 * @param rootDir 项目根目录；从该目录的 `package.json` 开始按 Node 规则解析
 * @returns `1` / `2`；未安装、版本无法解析或不是 1/2 时返回 `undefined`
 */
export function cloudflarePluginMajor(
  rootDir: string,
): CloudflarePluginMajor | undefined {
  const manifest = resolvePackageManifest(rootDir, "@cloudflare/vite-plugin");
  if (!manifest) return undefined;
  try {
    const raw = readFileSync(manifest, "utf8");
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    if (typeof version !== "string") return undefined;
    const major = Number.parseInt(version, 10);
    return major === 1 || major === 2 ? major : undefined;
  } catch {
    return undefined;
  }
}

/** 从项目根目录创建一个 `require`；路径非法时返回 `undefined`。 */
function projectRequire(
  rootDir: string,
): ReturnType<typeof createRequire> | undefined {
  try {
    return createRequire(join(rootDir, "package.json"));
  } catch {
    return undefined;
  }
}

/**
 * 解析某个包的 `package.json` 绝对路径。
 *
 * 先按 Node 规则解析 `<name>/package.json`（尊重 `exports`）；有些包不暴露
 * `package.json` 子路径，此时退回到入口文件所在目录向上找最近的清单文件。
 */
function resolvePackageManifest(
  rootDir: string,
  name: string,
): string | undefined {
  const requireFromProject = projectRequire(rootDir);
  if (!requireFromProject) return undefined;

  try {
    return requireFromProject.resolve(`${name}/package.json`);
  } catch {
    // 包没有导出 package.json，继续用入口文件反查。
  }

  try {
    let dir = dirname(requireFromProject.resolve(name));
    for (;;) {
      const candidate = join(dir, "package.json");
      if (existsSync(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
  } catch {
    return undefined;
  }
}
