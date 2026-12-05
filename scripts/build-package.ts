#!/usr/bin/env bun
/**
 * 单个 workspace 包的发布构建脚本。
 *
 * 为什么用 Vite：
 * - 仓库已经以 Vite 8（Rolldown）作为应用构建器，复用它可以把 TS / TSX
 *   转译成 ESM，不需要再引入 tsc 的 JS emit 或额外打包器；
 * - `preserveModules` 让产物保持 `src/` 的目录结构，与 tsc 生成的 `.d.ts`
 *   一一对应，避免声明文件引用到不存在的模块；
 * - 所有裸模块（`@vultro/*`、`convex`、`node:*` 等）保持 external，发布包
 *   由使用方自己的包管理器解析依赖，不会被重复打进每个包。
 *
 * 类型声明仍由 `tsc --emitDeclarationOnly` 生成：Vite/Rolldown 只负责 JS，
 * 不内置 `.d.ts` 生成能力。构建完成后由 `scripts/fix-dts.ts` 修正声明文件
 * 里的 `.ts` 相对导入后缀。
 */
import { readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { build } from "vite";

const packageDir = process.cwd();
const srcDir = join(packageDir, "src");
const require = createRequire(import.meta.url);

/** 递归收集 `src/` 下所有需要转译的 TS / TSX 文件。 */
function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (
      /\.(?:ts|tsx)$/.test(entry) &&
      !entry.endsWith(".d.ts") &&
      !entry.endsWith(".test.ts") &&
      !entry.endsWith(".test.tsx")
    ) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * 入口名使用相对 `src/` 的路径（去掉扩展名），例如：
 * `src/storage/index.ts` → `storage/index`，产物为 `dist/storage/index.js`。
 */
const entries = Object.fromEntries(
  collectSourceFiles(srcDir).map((file) => [
    relative(srcDir, file).replace(/\.(?:ts|tsx)$/, ""),
    file,
  ]),
);

if (Object.keys(entries).length === 0) {
  throw new Error(`包 ${packageDir} 的 src/ 下没有可构建的 TS 文件。`);
}

/**
 * 裸模块全部 external：
 * - 相对路径 / 绝对路径是包内模块，必须交给 Vite 转译；
 * - `node:` / `cloudflare:` / `workerd:` 由目标运行时提供；
 * - 其余裸包名（包括 workspace 包）由使用方的依赖树提供。
 */
function isExternal(id: string): boolean {
  return !id.startsWith(".") && !id.startsWith("/") && !id.startsWith("\0");
}

await build({
  configFile: false,
  root: packageDir,
  publicDir: false,
  logLevel: "warn",
  // Vite 默认把 `process.env` 替换成 `{}`（浏览器构建的安全默认值）。
  // 这些包发布后运行在 Node / Bun / workerd，必须保留真实环境变量；
  // 否则 `spawn(..., { env: { ...process.env } })` 会变成空对象，
  // `process.env.VULTRO_*` 也会全部读不到。
  define: {
    "process.env": "process.env",
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "esnext",
    minify: false,
    sourcemap: false,
    reportCompressedSize: false,
    // 库产物不需要 Vite 的 modulepreload polyfill。
    modulePreload: false,
    rollupOptions: {
      input: entries,
      external: isExternal,
      // 保留每个入口的导出；否则 Vite 的应用构建默认会按“入口只执行副作用”
      // 处理，把库入口的 export 全部 tree-shake 掉。
      preserveEntrySignatures: "strict",
      output: {
        format: "es",
        // 保持 src 目录结构，确保每个模块都有独立 JS 文件。
        preserveModules: true,
        preserveModulesRoot: srcDir,
        entryFileNames: "[name].js",
        chunkFileNames: "[name].js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
});

/**
 * 用 TypeScript 只生成 `.d.ts`。
 *
 * 直接调用本地 typescript 的 tsc 入口，避免依赖 shell 的 PATH；构建脚本
 * 在包目录下运行，因此 `tsconfig.build.json` 与 `outDir` 都相对于包目录。
 */
const tscBin = require.resolve("typescript/bin/tsc");
const declarations = Bun.spawnSync({
  cmd: [
    process.execPath,
    tscBin,
    "-p",
    "tsconfig.build.json",
    "--emitDeclarationOnly",
  ],
  cwd: packageDir,
  stdio: ["inherit", "inherit", "inherit"],
});
if (declarations.exitCode !== 0) {
  process.exit(declarations.exitCode ?? 1);
}

const fixed = Bun.spawnSync({
  cmd: [process.execPath, resolve(import.meta.dir, "fix-dts.ts")],
  cwd: packageDir,
  stdio: ["inherit", "inherit", "inherit"],
});
if (fixed.exitCode !== 0) {
  process.exit(fixed.exitCode ?? 1);
}
