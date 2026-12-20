#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 读取当前 `@vultro/cli` 的版本号。
 *
 * 单独放在 version.ts 中，避免 scaffold.ts 反过来依赖 CLI 入口形成循环引用。
 * 这里使用 path.join 而不是 `new URL("../package.json", import.meta.url)`：
 * 后一种写法在某些打包器里会被内联成 data URL，导致版本号被冻结。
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
