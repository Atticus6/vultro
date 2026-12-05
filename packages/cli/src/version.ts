#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 读取当前 `@vultro/cli` 的版本号。
 *
 * 为什么不直接在入口文件里读：
 * - `create` / `init` 生成新项目的依赖版本时需要同一个版本号；
 * - 单独放在这里可以避免 scaffold 模块反向 import CLI 入口，形成循环依赖。
 *
 * 注意不要写成 `new URL("../package.json", import.meta.url)`：Vite 会把这种
 * 模式内联成 data URL，版本号会被固化进构建产物；Turbo 缓存按源码而非
 * package.json version 命中时，发布出来的 CLI 会显示旧版本。这里用路径拼接，
 * 运行时从同目录的 package.json 读取（src/ 与 dist/ 都适用）。
 */
export function readVersion(): string {
  try {
    const packageJsonPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    );
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      version?: string;
    };
    return packageJson.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}
