/**
 * vultro build：构建可独立运行的后端 target JS（Bun 目标）。
 *
 * 流程与 dev 共用 target.ts，但不监听文件、不启动子进程：
 * 1. 按需 codegen；
 * 2. 生成 .vultro/build/entry.ts；
 * 3. 用 Bun.build 打包成 index.js（默认压缩并生成外置 sourcemap）；
 * 4. 打印产物大小与运行命令，产物由 `bun <out-dir>/index.js` 直接执行。
 */
import { readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { CliOptions } from "./args.ts";
import { localize } from "./i18n.ts";
import { findProjectDir } from "./project.ts";
import { buildTarget, resolveCliPrefix } from "./target.ts";

/** 默认输出目录，与 args.ts 的 outDir 默认值一致。 */
const DEFAULT_OUT_DIR = ".vultro/build";
/** 生成入口 TS 的固定工作目录；自定义 --out-dir 时仍把中间文件留在这里。 */
const BUILD_WORK_DIR = ".vultro/build";

/** 把未知错误转成可打印文本。 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 执行 vultro build，成功返回 0，失败打印错误并返回 1。 */
export async function runBuild(options: CliOptions): Promise<number> {
  try {
    // 当前独立构建产物基于 bun:sqlite + Bun.serve，只支持 Bun 目标；
    // Cloudflare Worker 等平台由 @vultro/nitro 的 Vite/Nitro 流程负责。
    if (options.runtime && options.runtime !== "bun") {
      throw new Error(
        localize(
          `vultro build currently only supports the Bun runtime (got "${options.runtime}"); use @vultro/nitro for Cloudflare Workers.`,
          `vultro build 当前仅支持 Bun 运行时（收到 "${options.runtime}"）；Cloudflare Worker 请使用 @vultro/nitro。`,
        ),
      );
    }

    const rootDir = findProjectDir(options.dir);
    const outDir = resolve(rootDir, options.outDir ?? DEFAULT_OUT_DIR);
    const entryDir = resolve(rootDir, BUILD_WORK_DIR);
    const prefix = resolveCliPrefix();
    const runtimeFile = fileURLToPath(
      new URL("./build-runtime.ts", import.meta.url),
    );

    const result = await buildTarget({
      rootDir,
      outDir,
      entryDir,
      prefix,
      runtime: {
        file: runtimeFile,
        exportName: "startBuildServer",
        source: "build",
      },
      codegen: options.codegen !== false,
      minify: options.minify ?? true,
      sourcemap: (options.sourcemap ?? true) ? "linked" : "none",
    });

    const bytes = statSync(result.targetFile).size;
    const gzipBytes = gzipSync(readFileSync(result.targetFile)).byteLength;
    const targetLabel =
      relative(rootDir, result.targetFile) || result.targetFile;
    const entryLabel = relative(rootDir, result.entryFile) || result.entryFile;
    const sourcemapLabel = result.sourcemapFile
      ? relative(rootDir, result.sourcemapFile) || result.sourcemapFile
      : undefined;

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            rootDir,
            outDir: relative(rootDir, outDir) || ".",
            entry: entryLabel,
            target: targetLabel,
            bytes,
            gzipBytes,
            ...(sourcemapLabel ? { sourcemap: sourcemapLabel } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      const projectPath = relative(process.cwd(), rootDir) || ".";
      console.log(`vultro build  ${projectPath}`);
      console.log(
        localize(
          `✓ Built backend: ${targetLabel} (${(bytes / 1024).toFixed(1)} KB, gzip ${(gzipBytes / 1024).toFixed(1)} KB)`,
          `✓ 后端构建完成：${targetLabel}（${(bytes / 1024).toFixed(1)} KB，gzip ${(gzipBytes / 1024).toFixed(1)} KB）`,
        ),
      );
      if (sourcemapLabel) {
        console.log(
          localize(
            `  Sourcemap: ${sourcemapLabel}`,
            `  Sourcemap：${sourcemapLabel}`,
          ),
        );
      }
      console.log(
        localize(`  Run: bun ${targetLabel}`, `  运行：bun ${targetLabel}`),
      );
    }
    return 0;
  } catch (error) {
    if (options.json) {
      console.log(
        JSON.stringify({ ok: false, error: errorMessage(error) }, null, 2),
      );
    } else {
      console.error(
        localize(
          `✗ build failed: ${errorMessage(error)}`,
          `✗ build 失败：${errorMessage(error)}`,
        ),
      );
    }
    return 1;
  }
}
