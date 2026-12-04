import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildCloudProduction,
  renderCloudEntry,
  writeCloudEntry,
} from "../src/cloud-dev.ts";
import {
  cleanupTempProjects,
  createTempProject,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

/** `runtime: "cloud"` 的入口生成测试。 */
afterEach(() => {
  cleanupTempProjects();
});

describe("cloud dev", () => {
  test("renderCloudEntry 生成 @vultro/runtime-cloud/worker 入口", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const code = renderCloudEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: { prefix: "/v1" },
    });

    expect(code).toContain(
      'import { createRuntime } from "@vultro/runtime-cloud/worker";',
    );
    expect(code).toContain(`from "${join(rootDir, "convex/schema.ts")}"`);
    expect(code).toContain(`from "${join(rootDir, "convex/messages.ts")}"`);
    expect(code).toContain('"messages": __module_0');
    expect(code).toContain('prefix: "/v1"');
    expect(code).toContain("export const VultroDO = runtime.VultroDO;");
    expect(code).toContain("export const VultroSyncDO = runtime.VultroSyncDO;");
    expect(code).toContain("export default runtime.worker;");
  });

  test("writeCloudEntry 写到 node_modules/.vultro/cloud-entry.ts", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const entryPath = writeCloudEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
    });

    expect(entryPath).toBe(join(rootDir, "node_modules/.vultro/cloud-entry.ts"));
    expect(existsSync(entryPath)).toBe(true);
    expect(readFileSync(entryPath, "utf8")).toContain("VultroSyncDO");
  });

  test("buildCloudProduction 只输出 dist/server/index.js，不生成 workerd.capnp 或 start.mjs", async () => {
    const rootDir = createTempProject();
    writeProjectFile(
      rootDir,
      "worker-entry.ts",
      'export default { fetch() { return new Response("ok"); } };\n',
    );

    await buildCloudProduction({
      rootDir,
      entryFile: join(rootDir, "worker-entry.ts"),
      logLevel: "silent",
    });

    const outDir = join(rootDir, "dist/server");
    expect(existsSync(join(outDir, "index.js"))).toBe(true);
    expect(existsSync(join(outDir, "workerd.capnp"))).toBe(false);
    expect(existsSync(join(outDir, "start.mjs"))).toBe(false);
  });
});
