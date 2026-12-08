import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findLocalBin, typecheckCommand } from "../src/typecheck.ts";

/**
 * Typecheck command selection: prefer the project-local tsc and use bun check
 * only when it is missing. Only command resolution is verified here; the
 * compiler never actually runs.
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
  test("prefers the project-local tsc", () => {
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

  test("uses the typescript shipped with the CLI when the project has no tsc", () => {
    const root = tempDir();
    const command = typecheckCommand(root);
    expect(command.label).toBe("tsc");
    expect(command.command).toContain("node_modules/.bin/tsc");
    expect(command.args[0]).toBe("-p");
    expect(command.args).toContain("--noEmit");
  });

  test("respects the runtime selected through an explicit VULTRO_BUN", () => {
    const root = tempDir();
    process.env.VULTRO_BUN = "/opt/bun/bin/bun";
    const command = typecheckCommand(root);
    expect(command.command).toBe("/opt/bun/bin/bun");
    expect(command.label).toContain("bun check");
  });
});
