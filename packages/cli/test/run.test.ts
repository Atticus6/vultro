import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args.ts";
import { findAppDir, viteArgs } from "../src/run.ts";

/**
 * `vultro dev` / `vultro build` 的参数解析与应用目录发现。
 *
 * CLI 只解释自己的 `--dir` / `--help` 等选项，其余参数原样透传给 Vite。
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
  test("findAppDir 从子目录向上找到 vite.config.ts", () => {
    const root = tempDir();
    const app = join(root, "apps", "demo");
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "vite.config.ts"), "export default {};");

    expect(findAppDir(join(app, "src"))).toBe(app);
  });

  test("findAppDir 也接受只有 vultro.config.ts 的 app", () => {
    const app = tempDir();
    writeFileSync(join(app, "vultro.config.ts"), "export default {};");

    expect(findAppDir(app)).toBe(app);
  });

  test("findAppDir 找不到配置时退回起始目录", () => {
    const directory = tempDir();

    expect(findAppDir(directory)).toBe(directory);
  });

  test("dev 透传 Vite 参数", () => {
    const options = parseArgs(["dev", "--port", "8787", "--host"]);

    expect(options.command).toBe("dev");
    expect(options.passthrough).toEqual(["--port", "8787", "--host"]);
    expect(viteArgs("dev", options.passthrough)).toEqual([
      "x",
      "vite",
      "--port",
      "8787",
      "--host",
    ]);
  });

  test("build 支持 --dir 且保留其它参数顺序", () => {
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
      "x",
      "vite",
      "build",
      "--mode",
      "production",
      "--emptyOutDir",
    ]);
  });

  test("--cf / --bun / --node 选择运行时，后写覆盖", () => {
    expect(parseArgs(["dev", "--bun"]).runtime).toBe("bun");
    expect(parseArgs(["build", "--cf"]).runtime).toBe("cloudflare");
    expect(parseArgs(["build", "--node"]).runtime).toBe("node");
    expect(parseArgs(["dev", "--bun", "--node"]).runtime).toBe("node");
    // 运行时旗标不进入 Vite 参数。
    expect(parseArgs(["dev", "--bun", "--port", "8787"]).passthrough).toEqual([
      "--port",
      "8787",
    ]);
  });

  test("`--` 之后的参数全部透传", () => {
    const options = parseArgs(["dev", "--", "--port", "1234", "extra"]);
    expect(options.passthrough).toEqual(["--port", "1234", "extra"]);
  });

  test("codegen 仍然拒绝未知选项", () => {
    expect(() => parseArgs(["codegen", "--port", "8787"])).toThrow(/未知选项/);
  });
});
