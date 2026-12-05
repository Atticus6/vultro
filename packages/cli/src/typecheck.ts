import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localize } from "./i18n.ts";

/**
 * 调用项目自己的 TypeScript 编译器做类型检查。
 *
 * 优先找项目侧安装的本地 `tsc`（`node_modules/.bin/tsc`），这样 CLI 不需要
 * Bun 也能工作，并且用的是目标项目的 TypeScript 版本与 tsconfig。只有找
 * 不到本地 tsc 时才退回 `bun check --no-script`，保证旧项目仍可用。
 *
 * 为什么不用全局 `tsc`：全局版本可能和项目依赖的 TypeScript 不一致，报错
 * 会更早出现、也更难解释。
 */

export interface TypecheckResult {
  ok: boolean;
  /** 项目没有 tsconfig.json 时为 true。 */
  skipped: boolean;
  detail: string;
  diagnostics: string[];
}

/** 跨平台的可执行文件名后缀。 */
function binaryName(name: string): string {
  return process.platform === "win32" ? `${name}.cmd` : name;
}

/**
 * 从起始目录向上寻找本地 bin（不过 Node 的 require.resolve，因为有些包
 * 只把可执行文件放进 `.bin`，并未声明为当前项目的直接依赖）。
 */
export function findLocalBin(startDir: string, name: string): string | undefined {
  const executable = binaryName(name);
  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, "node_modules", ".bin", executable);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** 类型检查命令及其可读名称，便于错误提示和测试。 */
export interface TypecheckCommand {
  command: string;
  args: string[];
  label: string;
}

/**
 * 选择类型检查命令：本地 tsc → bun check（兜底）。
 *
 * 显式设置 `VULTRO_BUN` 时优先尊重用户选择的 Bun，方便 CI 复用已有工具链。
 */
export function typecheckCommand(projectDir: string): TypecheckCommand {
  if (!process.env.VULTRO_BUN) {
    // 先找项目侧安装的 tsc；找不到时用 CLI 自己声明的 typescript（monorepo
    // 里 workspace 包不会互相 hoist bin，所以还要从 CLI 源码目录再找一次）。
    const tsc =
      findLocalBin(projectDir, "tsc") ??
      findLocalBin(dirname(fileURLToPath(import.meta.url)), "tsc");
    if (tsc) {
      return {
        command: tsc,
        args: [
          "-p",
          join(projectDir, "tsconfig.json"),
          "--noEmit",
          "--pretty",
          "false",
        ],
        label: "tsc",
      };
    }
  }
  return {
    command: process.env.VULTRO_BUN ?? "bun",
    args: ["check", "--no-script"],
    label: "bun check",
  };
}

/** 运行项目类型检查，返回可供 check / codegen 复用的结构化结果。 */
export function runTypecheck(projectDir: string): TypecheckResult {
  if (!existsSync(join(projectDir, "tsconfig.json"))) {
    return {
      ok: true,
      skipped: true,
      detail: localize(
        "No tsconfig.json in the project root; skipping typecheck",
        "项目根目录没有 tsconfig.json，跳过类型检查",
      ),
      diagnostics: [],
    };
  }

  const { command, args, label } = typecheckCommand(projectDir);
  const result = spawnSync(command, args, {
    cwd: projectDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  if (result.error) {
    return {
      ok: false,
      skipped: false,
      detail: localize(
        `Failed to start typecheck (${label}): ${result.error.message}`,
        `无法启动类型检查（${label}）：${result.error.message}`,
      ),
      diagnostics: [],
    };
  }

  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const diagnostics = output
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);

  if (result.status === 0) {
    // tsc 成功时通常没有输出；bun check 会输出 "No type errors"。
    const summary =
      diagnostics.find((line) => line.includes("No type errors")) ??
      localize(`Typecheck passed (${label})`, `类型检查通过（${label}）`);
    return { ok: true, skipped: false, detail: summary, diagnostics: [] };
  }

  return {
    ok: false,
    skipped: false,
    detail: localize(
      `Typecheck failed (${label}, exit code ${result.status ?? "unknown"})`,
      `类型检查失败（${label}，退出码 ${result.status ?? "unknown"}）`,
    ),
    // 只保留前 40 行，避免 CI 日志被一个错误刷屏；完整输出用户可以自行查看。
    diagnostics: diagnostics.slice(0, 40),
  };
}
