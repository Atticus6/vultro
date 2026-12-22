import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultOptions, parseArgs } from "../src/args.ts";
import {
  defaultBuildRuntime,
  readBuildMeta,
  targetFileForRuntime,
  writeBuildMeta,
} from "../src/build-meta.ts";

const created: string[] = [];
afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("CLI 参数解析", () => {
  test("create / init 默认生成独立项目依赖，显式开启后使用工作区依赖", () => {
    for (const command of ["create", "init"]) {
      expect(parseArgs([command]).workspace).toBe(false);
      expect(parseArgs([command, "--workspace"]).workspace).toBe(true);
      expect(parseArgs([command, "--workspace", "--no-workspace"]).workspace).toBe(
        false,
      );
    }
  });

  test("create 只接受 Todo 模板", () => {
    expect(parseArgs(["create", "--template", "todo"]).template).toBe("todo");
    expect(() => parseArgs(["create", "--template", "chat"])).toThrow("must be todo");
  });

  test("start 支持指定 runtime、端口和 host", () => {
    const options = parseArgs([
      "start",
      ".",
      "--runtime",
      "node",
      "--port",
      "4000",
      "--host",
      "0.0.0.0",
    ]);
    expect(options.command).toBe("start");
    expect(options.runtime).toBe("node");
    expect(options.devPort).toBe(4000);
    expect(options.devHost).toBe("0.0.0.0");
  });

  test("build 支持 --runtime 以及三个运行时简写", () => {
    expect(parseArgs(["build", "--runtime", "node"]).runtime).toBe("node");
    expect(parseArgs(["build", "--bun"]).runtime).toBe("bun");
    expect(parseArgs(["build", "--node"]).runtime).toBe("node");
    expect(parseArgs(["build", "--cloudflare"]).runtime).toBe("cloudflare");
    expect(parseArgs(["build", "--out-dir", "dist"]).outDir).toBe("dist");
  });

  test("dev / start 的端口默认值由命令自行决定", () => {
    expect(defaultOptions().devPort).toBeUndefined();
    expect(parseArgs(["start"]).devPort).toBeUndefined();
    expect(parseArgs(["dev"]).devPort).toBeUndefined();
  });

  test("dev 接受三个运行时的简写和完整参数", () => {
    for (const runtime of ["bun", "node", "cloudflare"] as const) {
      expect(parseArgs(["dev", `--${runtime}`]).runtime).toBe(runtime);
      expect(parseArgs(["dev", `--runtime=${runtime}`]).runtime).toBe(runtime);
    }
  });
});

describe("构建元信息", () => {
  test("按运行时选择产物名并读写 meta.json", () => {
    expect(targetFileForRuntime("bun")).toBe("index.js");
    expect(targetFileForRuntime("node")).toBe("index.mjs");
    expect(["bun", "node"]).toContain(defaultBuildRuntime());

    const outDir = mkdtempSync(join(tmpdir(), "vultro-meta-"));
    created.push(outDir);
    expect(readBuildMeta(outDir)).toBeNull();
    writeBuildMeta(outDir, {
      version: 1,
      runtime: "node",
      target: "index.mjs",
      entry: ".vultro/build/entry.ts",
      builtAt: "2026-01-01T00:00:00.000Z",
    });
    expect(readBuildMeta(outDir)).toEqual({
      version: 1,
      runtime: "node",
      target: "index.mjs",
      entry: ".vultro/build/entry.ts",
      builtAt: "2026-01-01T00:00:00.000Z",
    });
  });
});
