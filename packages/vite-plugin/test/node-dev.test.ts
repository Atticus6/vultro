import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderNodeEntry, writeNodeEntry } from "../src/node-dev.ts";
import {
  cleanupTempProjects,
  createTempProject,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

/** Entry generation for `runtime: "node"`: dev exports the runtime, build starts a standalone server. */
afterEach(() => {
  cleanupTempProjects();
});

describe("node dev", () => {
  test("the dev entry only exports the runtime, with no server / socket", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const code = renderNodeEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: { prefix: "/v1" },
      node: { port: 8789, hostname: "127.0.0.1", dataDir: join(rootDir, ".vultro") },
      mode: "dev",
    });

    expect(code).toContain('import { createNodeRuntime } from "@vultro/runtime-node";');
    expect(code).toContain(`from "${join(rootDir, "convex/schema.ts")}"`);
    expect(code).toContain(`from "${join(rootDir, "convex/messages.ts")}"`);
    expect(code).toContain('"messages": __module_0');
    expect(code).toContain('prefix: "/v1"');
    expect(code).toContain("export { runtime };");
    expect(code).not.toContain("createNodeServer");
    expect(code).not.toContain("unix:");
  });

  test("writeNodeEntry writes to node_modules/.vultro/node-entry.ts", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const entryPath = writeNodeEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      node: { port: 8789, hostname: "127.0.0.1", dataDir: join(rootDir, ".vultro") },
      mode: "dev",
    });

    expect(entryPath).toBe(join(rootDir, "node_modules/.vultro/node-entry.ts"));
  });

  test("the build entry starts a TCP server that serves dist/client", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const code = renderNodeEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      node: { port: 8789, hostname: "0.0.0.0", dataDir: join(rootDir, ".vultro") },
      mode: "build",
    });

    expect(code).toContain(
      'import { createNodeRuntime, createNodeServer } from "@vultro/runtime-node";',
    );
    expect(code).toContain(
      'const staticDir = fileURLToPath(new URL("../client", import.meta.url));',
    );
    expect(code).toContain("port: Number(process.env.PORT ?? 8789)");
    expect(code).toContain('hostname: process.env.HOST ?? "0.0.0.0"');
    expect(code).toContain('process.env.VULTRO_DATA_DIR ?? "./.vultro"');
    expect(code).not.toContain("export { runtime };");
  });
});
