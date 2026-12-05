#!/usr/bin/env bun
/**
 * 修正 `tsc` 生成的 `.d.ts` 中的相对导入后缀。
 *
 * 背景：本仓库源码使用 `./foo.ts` 形式的显式扩展名（Bun / Vite 直接运行
 * TypeScript 时需要）。`tsconfig.build.base.json` 已开启
 * `rewriteRelativeImportExtensions`，它会正确改写产出的 `.js`，但
 * TypeScript 5.9 仍会在 `.d.ts` 里保留 `.ts` 后缀；发布到 npm 后源码文件
 * 不存在，使用方的类型检查会解析失败。
 *
 * 因此每个包构建完成后运行本脚本，把 `dist/**` 的 `.d.ts` 中相对导入的
 * `.ts` / `.tsx` 后缀改成 `.js`。只处理相对路径（以 `.` 开头），不会误改
 * 包名或 URL。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const distDir = resolve(process.cwd(), "dist");

/** 递归收集目录下所有 `.d.ts` 文件。 */
function collectDeclarationFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      files.push(...collectDeclarationFiles(fullPath));
    } else if (entry.endsWith(".d.ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * 匹配 `from "./x.ts"`、`export ... from './x.tsx'` 与
 * `import("./x.ts")` 中的相对路径；捕获前缀、路径和引号。
 */
const RELATIVE_TS_IMPORT =
  /(\bfrom\s*["']|\bimport\s*\(\s*["'])(\.[^"']+?)\.(?:ts|tsx)(["'])/g;

let changed = 0;
for (const file of collectDeclarationFiles(distDir)) {
  const original = readFileSync(file, "utf8");
  const next = original.replace(
    RELATIVE_TS_IMPORT,
    (_match, prefix: string, specifier: string, quote: string) =>
      `${prefix}${specifier}.js${quote}`,
  );
  if (next !== original) {
    writeFileSync(file, next);
    changed += 1;
  }
}

console.log(`fix-dts: 已修正 ${changed} 个声明文件（${distDir}）`);
