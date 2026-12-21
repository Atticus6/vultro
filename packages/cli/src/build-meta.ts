/**
 * 构建产物元信息：记录本次 build 选用的运行时和入口文件，供 vultro start 自动发现。
 *
 * 产物目录默认 `.vultro/build/`，同时写入 `meta.json`：
 * - Bun 产物：`index.js`；
 * - Node 产物：`index.mjs`（强制 ESM，不依赖项目 package.json 的 type）；
 * - Cloudflare Worker 产物：`server/index.mjs`，不可通过 vultro start 启动。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 默认构建输出目录。 */
export const DEFAULT_BUILD_OUT_DIR = ".vultro/build";

/** 入口 TS 的固定工作目录；自定义 --out-dir 时仍把中间文件留在这里。 */
export const BUILD_WORK_DIR = ".vultro/build";

/** 构建元信息文件名。 */
export const BUILD_META_FILE = "meta.json";

/** 支持使用 vultro start 启动的本地构建目标。 */
export type BuildRuntime = "bun" | "node";

/** 写入 meta.json 的结构。 */
export interface BuildMeta {
  /** 元信息格式版本，便于以后兼容扩展。 */
  version: 1;
  /** 本次构建的目标运行时。 */
  runtime: BuildRuntime | "cloudflare";
  /** 相对 outDir 的产物文件名，例如 index.js / index.mjs。 */
  target: string;
  /** 相对项目根目录的入口 TS 路径。 */
  entry?: string;
  /** ISO 构建时间。 */
  builtAt: string;
}

/** 当前 CLI 进程默认使用的运行时：在 Bun 下默认 bun，纯 Node 下默认 node。 */
export function defaultBuildRuntime(): BuildRuntime {
  return process.versions.bun ? "bun" : "node";
}

/** 指定运行时的默认产物文件名。 */
export function targetFileForRuntime(runtime: BuildRuntime): string {
  return runtime === "node" ? "index.mjs" : "index.js";
}

/** 读取 outDir 下的 meta.json；不存在、损坏或格式不符时返回 null。 */
export function readBuildMeta(outDir: string): BuildMeta | null {
  const path = join(outDir, BUILD_META_FILE);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<BuildMeta>;
    if (
      parsed.runtime !== "bun" &&
      parsed.runtime !== "node" &&
      parsed.runtime !== "cloudflare"
    )
      return null;
    if (typeof parsed.target !== "string" || parsed.target.length === 0) {
      return null;
    }
    return {
      version: 1,
      runtime: parsed.runtime,
      target: parsed.target,
      ...(typeof parsed.entry === "string" ? { entry: parsed.entry } : {}),
      builtAt:
        typeof parsed.builtAt === "string" ? parsed.builtAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

/** 把构建元信息写入 outDir/meta.json。 */
export function writeBuildMeta(outDir: string, meta: BuildMeta): void {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, BUILD_META_FILE),
    `${JSON.stringify(meta, null, 2)}\n`,
    "utf8",
  );
}
