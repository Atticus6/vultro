import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localize } from "./i18n.ts";

/**
 * Runs typechecking with the project's own TypeScript compiler.
 *
 * A project-local `tsc` (`node_modules/.bin/tsc`) is preferred, so the CLI works
 * without Bun and uses the target project's TypeScript version and tsconfig.
 * Only when no local tsc exists does it fall back to `bun check --no-script` so
 * older projects keep working.
 *
 * Why not a global `tsc`: a global version may differ from the project's
 * TypeScript, producing errors earlier and harder to explain.
 */

export interface TypecheckResult {
  ok: boolean;
  /** True when the project has no tsconfig.json. */
  skipped: boolean;
  detail: string;
  diagnostics: string[];
}

/** Cross-platform executable name suffix. */
function binaryName(name: string): string {
  return process.platform === "win32" ? `${name}.cmd` : name;
}

/**
 * Searches upward from the start directory for a local bin (without Node's
 * require.resolve, because some packages only ship an executable in `.bin` and
 * are not declared as a direct dependency of the project).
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

/** Typecheck command plus a readable label for error messages and tests. */
export interface TypecheckCommand {
  command: string;
  args: string[];
  label: string;
}

/**
 * Chooses the typecheck command: local tsc → bun check (fallback).
 *
 * An explicit `VULTRO_BUN` is respected so CI can reuse an existing toolchain.
 */
export function typecheckCommand(projectDir: string): TypecheckCommand {
  if (!process.env.VULTRO_BUN) {
    // Look for a project-local tsc first; when missing use the typescript the
    // CLI itself declares (workspace packages do not hoist bins into each other,
    // so search from the CLI source directory too).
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

/** Runs the project typecheck and returns a structured result for check / codegen. */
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
    // tsc usually prints nothing on success; bun check prints "No type errors".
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
    // Keep only the first 40 lines so one error cannot flood CI logs; users can
    // run the compiler themselves for the full output.
    diagnostics: diagnostics.slice(0, 40),
  };
}
