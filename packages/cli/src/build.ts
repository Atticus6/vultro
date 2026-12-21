/** vultro build：通过 Nitro 生成可由 vultro start 启动的后端产物。 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "nitro/builder";
import type { CliOptions } from "./args.ts";
import {
  BUILD_WORK_DIR,
  DEFAULT_BUILD_OUT_DIR,
  defaultBuildRuntime,
  targetFileForRuntime,
  writeBuildMeta,
  type BuildRuntime,
} from "./build-meta.ts";
import { localize } from "./i18n.ts";
import { findProjectDir } from "./project.ts";
import { createBackendNitro } from "./nitro-backend.ts";
import { resolveCliPrefix, writeRegistry } from "./registry.ts";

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

    const runtime: BuildRuntime =
      options.runtime === "bun" || options.runtime === "node"
        ? options.runtime
        : defaultBuildRuntime();
    const rootDir = findProjectDir(options.dir);
    const outDir = resolve(rootDir, options.outDir ?? DEFAULT_BUILD_OUT_DIR);
    const entryDir = resolve(rootDir, BUILD_WORK_DIR);
    const prefix = resolveCliPrefix();
    const entryFile = await writeRegistry(rootDir, entryDir, prefix, options.codegen);
    const targetName = targetFileForRuntime(runtime);
    const nitro = await createBackendNitro(rootDir, runtime, entryFile, {
      // 保持原有的单文件入口。自定义 outDir 可能含用户文件，不能用 prepare() 清空。
      output: { dir: outDir, serverDir: outDir },
      inlineDynamicImports: true,
      rolldownConfig: { output: { entryFileNames: targetName } },
      minify: options.minify,
      sourcemap: options.sourcemap,
      ...(options.json ? { logLevel: 0 } : {}),
    });
    try {
      await build(nitro);
    } finally {
      await nitro.close();
    }
    const targetFile = join(outDir, targetName);
    const contents = readFileSync(targetFile);
    const bytes = contents.byteLength;
    const gzipBytes = gzipSync(contents).byteLength;
    const mapFile = `${targetFile}.map`;
    const oldFile = join(
      outDir,
      targetFileForRuntime(runtime === "bun" ? "node" : "bun"),
    );
    writeBuildMeta(outDir, {
      version: 1,
      runtime,
      target: targetName,
      entry: relative(rootDir, entryFile) || entryFile,
      builtAt: new Date().toISOString(),
    });
    // 成功构建并更新元信息后，才清理另一平台的旧产物和已禁用的 sourcemap。
    rmSync(oldFile, { force: true });
    rmSync(`${oldFile}.map`, { force: true });
    if (!options.sourcemap) rmSync(mapFile, { force: true });

    const targetLabel = relative(rootDir, targetFile) || targetFile;
    const entryLabel = relative(rootDir, entryFile) || entryFile;
    const sourcemapLabel =
      options.sourcemap && existsSync(mapFile)
        ? relative(rootDir, mapFile) || mapFile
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
