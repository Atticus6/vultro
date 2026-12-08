import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args.ts";
import { findAppDir, findLocalVite, viteArgs, viteCommand } from "../src/run.ts";

/**
 * Argument parsing and app-directory discovery for `vultro dev` / `vultro build`.
 *
 * The CLI only interprets its own options such as `--dir` / `--help`; everything
 * else is passed through to Vite unchanged.
 */

const created: string[] = [];

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "vultro-run-"));
  created.push(directory);
  return directory;
}

describe("vultro dev / build", () => {
  test("findAppDir walks up from a subdirectory to vite.config.ts", () => {
    const root = tempDir();
    const app = join(root, "apps", "demo");
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "vite.config.ts"), "export default {};");

    expect(findAppDir(join(app, "src"))).toBe(app);
  });

  test("findAppDir also accepts an app with only vultro.config.ts", () => {
    const app = tempDir();
    writeFileSync(join(app, "vultro.config.ts"), "export default {};");

    expect(findAppDir(app)).toBe(app);
  });

  test("findAppDir falls back to the start directory when no config exists", () => {
    const directory = tempDir();

    expect(findAppDir(directory)).toBe(directory);
  });

  test("dev passes Vite arguments through", () => {
    const options = parseArgs(["dev", "--port", "8787", "--host"]);

    expect(options.command).toBe("dev");
    expect(options.passthrough).toEqual(["--port", "8787", "--host"]);
    expect(viteArgs("dev", options.passthrough)).toEqual(["--port", "8787", "--host"]);
    // Explicit Bun mode uses `bun --bun x vite` to force Vite onto the Bun runtime.
    expect(viteArgs("dev", options.passthrough, true)).toEqual([
      "--bun",
      "x",
      "vite",
      "--port",
      "8787",
      "--host",
    ]);
  });

  test("build supports --dir and keeps the order of other arguments", () => {
    const options = parseArgs([
      "build",
      "--dir",
      "apps/play",
      "--mode",
      "production",
      "--",
      "--emptyOutDir",
    ]);

    expect(options.command).toBe("build");
    expect(options.dir).toBe("apps/play");
    expect(options.passthrough).toEqual(["--mode", "production", "--emptyOutDir"]);
    expect(viteArgs("build", options.passthrough)).toEqual([
      "build",
      "--mode",
      "production",
      "--emptyOutDir",
    ]);
    expect(viteArgs("build", options.passthrough, true)).toEqual([
      "--bun",
      "x",
      "vite",
      "build",
      "--mode",
      "production",
      "--emptyOutDir",
    ]);
  });

  test("--cf / --bun / --node / --cloud select the runtime, with later flags winning", () => {
    expect(parseArgs(["dev", "--bun"]).runtime).toBe("bun");
    expect(parseArgs(["build", "--cf"]).runtime).toBe("cloudflare");
    expect(parseArgs(["build", "--node"]).runtime).toBe("node");
    expect(parseArgs(["dev", "--cloud"]).runtime).toBe("cloud");
    expect(parseArgs(["dev", "--bun", "--node"]).runtime).toBe("node");
    // Runtime flags never become Vite arguments.
    expect(parseArgs(["dev", "--bun", "--port", "8787"]).passthrough).toEqual([
      "--port",
      "8787",
    ]);
  });

  test("everything after `--` is passed through", () => {
    const options = parseArgs(["dev", "--", "--port", "1234", "extra"]);
    expect(options.passthrough).toEqual(["--port", "1234", "extra"]);
  });

  test("codegen still rejects unknown options", () => {
    expect(() => parseArgs(["codegen", "--port", "8787"])).toThrow(/未知选项/);
  });

  test("prefers the project-local vite and falls back to npx", () => {
    const root = tempDir();
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    const localVite = join(root, "node_modules", ".bin", "vite");
    writeFileSync(localVite, "");
    chmodSync(localVite, 0o755);

    expect(findLocalVite(root)).toBe(localVite);
    expect(viteCommand(root, "dev", ["--port", "1234"])).toEqual({
      command: localVite,
      args: ["--port", "1234"],
      label: "vite (local)",
    });

    const emptyRoot = tempDir();
    expect(findLocalVite(emptyRoot)).toBeUndefined();
    expect(viteCommand(emptyRoot, "build", []).command).toBe("npx");

    // runtime: "bun" uses `bun --bun x vite` directly so the dev runtime can
    // reach Bun.SQL.
    expect(viteCommand(root, "dev", [], "bun")).toEqual({
      command: "bun",
      args: ["--bun", "x", "vite"],
      label: "bun x vite",
    });
  });
});
