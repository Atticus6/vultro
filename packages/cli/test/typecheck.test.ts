import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findLocalBin, typecheckCommand } from "../src/typecheck.ts";

/**
 * 类型检查命令的选择逻辑：优先项目本地 tsc，只有缺失时才用 bun check。
 * 这里只验证命令解析，不真的跑编译器。
 */

const created: string[] = [];
const originalBun = process.env.VULTRO_BUN;

afterEach(() => {
  if (originalBun === undefined) delete process.env.VULTRO_BUN;
  else process.env.VULTRO_BUN = originalBun;
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "vultro-typecheck-"));
  created.push(directory);
  return directory;
}

describe("typecheckCommand", () => {
  test("优先使用项目本地的 tsc", () => {
    const root = tempDir();
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    const tsc = join(root, "node_modules", ".bin", "tsc");
    writeFileSync(tsc, "");
    chmodSync(tsc, 0o755);

    expect(findLocalBin(root, "tsc")).toBe(tsc);
    const command = typecheckCommand(root);
    expect(command.command).toBe(tsc);
    expect(command.label).toBe("tsc");
    expect(command.args).toEqual([
      "-p",
      join(root, "tsconfig.json"),
      "--noEmit",
      "--pretty",
      "false",
    ]);
  });

  test("项目没有 tsc 时使用 CLI 自带的 typescript", () => {
    const root = tempDir();
    const command = typecheckCommand(root);
    expect(command.label).toBe("tsc");
    expect(command.command).toContain("node_modules/.bin/tsc");
    expect(command.args[0]).toBe("-p");
    expect(command.args).toContain("--noEmit");
  });

  test("显式 VULTRO_BUN 时尊重用户选择的运行时", () => {
    const root = tempDir();
    process.env.VULTRO_BUN = "/opt/bun/bin/bun";
    const command = typecheckCommand(root);
    expect(command.command).toBe("/opt/bun/bin/bun");
    expect(command.label).toContain("bun check");
  });
});
