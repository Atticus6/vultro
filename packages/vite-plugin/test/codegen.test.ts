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
 * Strategy tests for `runCodegen`.
 *
 * `bun:test` itself runs on Bun, so the `api` strategy is the default here; the
 * `process` strategy is forced once as well, to make sure both paths really
 * produce files.
 */

afterEach(() => {
  cleanupTempProjects();
});

function readGenerated(rootDir: string, fileName: string): string {
  return readFileSync(join(rootDir, "convex/_generated", fileName), "utf8");
}

describe("runCodegen", () => {
  test("the auto strategy uses the in-process API on Bun", async () => {
    expect(isBunRuntime()).toBe(true);

    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const result = await runCodegen({ rootDir });

    expect(result.strategy).toBe("api");
    expect(result.files.some((file) => file.status === "created")).toBe(true);
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"messages"');
  }, 20_000);

  test("the in-process API sees edited modules (module cache invalidated)", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const first = await runCodegen({ rootDir, strategy: "api" });
    expect(first.strategy).toBe("api");
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"send"');

    // Rename and drop send: if the module cache were not cleared, the second run
    // would still see send.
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

  test("the process strategy generates through a child process", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const result = await runCodegen({ rootDir, strategy: "process" });

    expect(result.strategy).toBe("process");
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"messages"');
  }, 20_000);
});
