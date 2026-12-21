/**
 * vultro build：用 Rolldown 构建可独立运行的后端 target JS。
 *
 * 支持 bun / node 两种目标运行时：
 * 1. 按需 codegen；
 * 2. 生成 .vultro/build/entry.ts；
 * 3. 用 Rolldown 打包成 index.js（bun）或 index.mjs（node），默认压缩并生成外置 sourcemap；
 * 4. 写入 .vultro/build/meta.json，之后可直接 `vultro start` 启动。
 *
 * 构建命令本身不依赖 Bun 运行时：在纯 Node 环境下也可以执行，默认根据当前
 * 进程决定目标（Bun 下默认 bun，Node 下默认 node），也可用 --runtime 显式覆盖。
 */
import { readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { CliOptions } from "./args.ts";
import {
  BUILD_WORK_DIR,
  DEFAULT_BUILD_OUT_DIR,
  defaultBuildRuntime,
  writeBuildMeta,
} from "./build-meta.ts";
import { localize } from "./i18n.ts";
import { findProjectDir } from "./project.ts";
import { buildTarget, resolveCliPrefix, type TargetRuntime } from "./target.ts";

/** 把未知错误转成可打印文本。 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 执行 vultro build，成功返回 0，失败打印错误并返回 1。 */
export async function runBuild(options: CliOptions): Promise<number> {
  try {
    if (options.runtime === "cloudflare") {
      throw new Error(
        localize(
          'vultro build only supports the "bun" and "node" runtimes; use @vultro/nitro for Cloudflare Workers.',
          "vultro build 只支持 bun 和 node 运行时；Cloudflare Worker 请使用 @vultro/nitro。",
        ),
      );
    }

    const runtime: TargetRuntime =
      options.runtime === "bun" || options.runtime === "node"
        ? options.runtime
        : defaultBuildRuntime();
    const rootDir = findProjectDir(options.dir);
    const outDir = resolve(rootDir, options.outDir ?? DEFAULT_BUILD_OUT_DIR);
    const entryDir = resolve(rootDir, BUILD_WORK_DIR);
    const prefix = resolveCliPrefix();
    const runtimeFile = fileURLToPath(
      new URL(
        runtime === "node" ? "./build-runtime-node.ts" : "./build-runtime.ts",
        import.meta.url,
      ),
    );

    const result = await buildTarget({
      rootDir,
      outDir,
      entryDir,
      prefix,
      target: runtime,
      runtime: {
        file: runtimeFile,
        exportName: "startBuildServer",
        source: "build",
      },
      codegen: options.codegen !== false,
      minify: options.minify ?? true,
      sourcemap: (options.sourcemap ?? true) ? "linked" : "none",
    });
    writeBuildMeta(outDir, {
      version: 1,
      runtime,
      target: relative(outDir, result.targetFile) || result.targetFile,
      entry: relative(rootDir, result.entryFile) || result.entryFile,
      builtAt: new Date().toISOString(),
    });

    const bytes = statSync(result.targetFile).size;
    const gzipBytes = gzipSync(readFileSync(result.targetFile)).byteLength;
    const targetLabel = relative(rootDir, result.targetFile) || result.targetFile;
    const entryLabel = relative(rootDir, result.entryFile) || result.entryFile;
    const sourcemapLabel = result.sourcemapFile
      ? relative(rootDir, result.sourcemapFile) || result.sourcemapFile
      : undefined;

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            runtime,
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
          localize(`  Sourcemap: ${sourcemapLabel}`, `  Sourcemap：${sourcemapLabel}`),
        );
      }
      const directRun = `${runtime === "node" ? "node" : "bun"} ${targetLabel}`;
      console.log(
        localize(
          `  Run: vultro start  (or ${directRun})`,
          `  运行：vultro start（或 ${directRun}）`,
        ),
      );
    }
    return 0;
  } catch (error) {
    if (options.json) {
      console.log(JSON.stringify({ ok: false, error: errorMessage(error) }, null, 2));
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
