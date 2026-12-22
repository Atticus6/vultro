/** vultro build：通过 Nitro 生成独立服务或 Cloudflare Worker 产物。 */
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
    const runtime = options.runtime ?? defaultBuildRuntime();
    const rootDir = findProjectDir(options.dir);
    const outDir = resolve(rootDir, options.outDir ?? DEFAULT_BUILD_OUT_DIR);
    const entryDir = resolve(rootDir, BUILD_WORK_DIR);
    const prefix = resolveCliPrefix();
    const entryFile = await writeRegistry(rootDir, entryDir, prefix, options.codegen);
    // Worker 使用 Nitro 的 server/ 布局，避免覆盖同一目录中的本地服务入口。
    const targetName =
      runtime === "cloudflare" ? "server/index.mjs" : targetFileForRuntime(runtime);
    const nitro = await createBackendNitro(
      rootDir,
      runtime,
      entryFile,
      {
        output: {
          dir: outDir,
          serverDir: join(outDir, runtime === "cloudflare" ? "server" : "."),
        },
        // 本地服务保持单文件入口；Worker 保留 Nitro 默认的分块布局。
        ...(runtime !== "cloudflare" && {
          inlineDynamicImports: true,
          rolldownConfig: { output: { entryFileNames: targetName } },
        }),
        // 本地 workerd 版本可能早于兼容日期，显式开启 Worker 依赖的 Node API。
        ...(runtime === "cloudflare" && {
          cloudflare: { wrangler: { compatibility_flags: ["nodejs_compat"] } },
        }),
        minify: options.minify,
        sourcemap: options.sourcemap,
        ...(options.json ? { logLevel: 0 } : {}),
      },
      prefix,
    );
    try {
      await build(nitro);
    } finally {
      await nitro.close();
    }
    const targetFile = join(outDir, targetName);
    // 统一转成 Uint8Array，避免跨工作区 Buffer 类型不兼容。
    const contents = new Uint8Array(readFileSync(targetFile));
    const bytes = contents.byteLength;
    const gzipBytes = gzipSync(contents).byteLength;
    const mapFile = `${targetFile}.map`;
    writeBuildMeta(outDir, {
      version: 1,
      runtime,
      target: targetName,
      entry: relative(rootDir, entryFile) || entryFile,
      builtAt: new Date().toISOString(),
    });
    // 成功构建并更新元信息后，才清理另一平台的旧产物和已禁用的 sourcemap。
    if (runtime !== "cloudflare") {
      const other = join(
        outDir,
        targetFileForRuntime(runtime === "bun" ? "node" : "bun"),
      );
      rmSync(other, { force: true });
      rmSync(`${other}.map`, { force: true });
    }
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
      if (runtime === "cloudflare") {
        const config = relative(rootDir, join(outDir, "server", "wrangler.json"));
        console.log(
          localize(`  Worker configuration: ${config}`, `  Worker 配置：${config}`),
        );
      } else {
        const directRun = `${runtime} ${targetLabel}`;
        console.log(
          localize(
            `  Run: vultro start  (or ${directRun})`,
            `  运行：vultro start（或 ${directRun}）`,
          ),
        );
      }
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
