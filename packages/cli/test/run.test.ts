import { describe, expect, test } from "bun:test";
import { parseArgs } from "../src/args.ts";
import { viteArgs } from "../src/run.ts";

/**
 * `vultro dev` / `vultro build` 的参数解析。
 *
 * CLI 只解释自己的 `--dir` / `--help` 等选项，其余参数原样透传给 Vite。
 */

describe("vultro dev / build", () => {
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
