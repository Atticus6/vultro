import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

/**
 * 调用 Bun 自带的 TypeScript 检查器。
 *
 * 为什么不用 `tsc`：
 * - Bun 1.4 的 `bun check` 与 tsc 报同样的错误，但会并行检查；
 * - 项目本身已经用 `bun check` 作为类型检查入口，CLI 保持一致。
 *
 * `--no-script` 很关键：如果目标项目的 package.json 里恰好有名为
 * `check` 的脚本（比如 `cf workers types && vp check`），Bun 默认会执行
 * 那个脚本而不是类型检查器，可能导致递归或完全跑错东西。
 */

export interface TypecheckResult {
  ok: boolean;
  /** 项目没有 tsconfig.json 时为 true。 */
  skipped: boolean;
  detail: string;
  diagnostics: string[];
}

/** 运行 `bun check --no-script`。 */
export function runTypecheck(projectDir: string): TypecheckResult {
  if (!existsSync(join(projectDir, "tsconfig.json"))) {
    return {
      ok: true,
      skipped: true,
      detail: "项目根目录没有 tsconfig.json，跳过类型检查",
      diagnostics: [],
    };
  }

  const result = spawnSync(process.execPath, ["check", "--no-script"], {
    cwd: projectDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  if (result.error) {
    return {
      ok: false,
      skipped: false,
      detail: `无法启动类型检查：${result.error.message}`,
      diagnostics: [],
    };
  }

  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const diagnostics = output
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);

  if (result.status === 0) {
    const summary = diagnostics.find((line) => line.includes("No type errors"));
    return {
      ok: true,
      skipped: false,
      detail: summary ?? "类型检查通过",
      diagnostics: [],
    };
  }

  return {
    ok: false,
    skipped: false,
    detail: `类型检查失败（退出码 ${result.status ?? "unknown"}）`,
    // 只保留前 40 行，避免 CI 日志被一个错误刷屏；完整输出用户可以
    // 直接运行 `bun check` 查看。
    diagnostics: diagnostics.slice(0, 40),
  };
}
