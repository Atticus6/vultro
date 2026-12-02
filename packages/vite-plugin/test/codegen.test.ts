import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isBunRuntime, runCodegen } from "../src/codegen.ts";
import {
  cleanupTempProjects,
  createTempProject,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

/**
 * `runCodegen` 的策略测试。
 *
 * `bun:test` 本身运行在 Bun 上，所以默认走 `api` 策略；同时强制一次
 * `process` 策略，保证两条路径都真的能生成文件。
 */

afterEach(() => {
  cleanupTempProjects();
});

function readGenerated(rootDir: string, fileName: string): string {
  return readFileSync(join(rootDir, "convex/_generated", fileName), "utf8");
}

describe("runCodegen", () => {
  test("Bun 下 auto 策略使用进程内 API", async () => {
    expect(isBunRuntime()).toBe(true);

    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const result = await runCodegen({ rootDir });

    expect(result.strategy).toBe("api");
    expect(result.files.some((file) => file.status === "created")).toBe(true);
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"messages"');
  }, 20_000);

  test("进程内 API 能读到改动后的模块（模块缓存已失效）", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const first = await runCodegen({ rootDir, strategy: "api" });
    expect(first.strategy).toBe("api");
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"send"');

    // 改名并删除 send：如果模块缓存没清，第二次生成仍会看到 send。
    writeProjectFile(
      rootDir,
      "convex/messages.ts",
      `import { query } from "./_generated/server";

export const listAll = query({
  args: {},
  handler: async (ctx) => ctx.db.query("messages").collect(),
});
`,
    );

    await runCodegen({ rootDir, strategy: "api" });
    const apiDts = readGenerated(rootDir, "api.d.ts");
    expect(apiDts).toContain('"listAll"');
    expect(apiDts).not.toContain('"send"');
  }, 20_000);

  test("process 策略通过子进程生成", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const result = await runCodegen({ rootDir, strategy: "process" });

    expect(result.strategy).toBe("process");
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"messages"');
  }, 20_000);
});
