import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderBunEntry, writeBunEntry } from "../src/bun-dev.ts";
import { shouldProxyToVultro } from "../src/index.ts";
import {
  cleanupTempProjects,
  createTempProject,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

/**
 * The `runtime: "bun"` dev chain: Bun entry generation plus Vite middleware
 * routing. The real runtime is covered by `bun scripts/e2e.ts` after switching the
 * runtime by hand.
 */

afterEach(() => {
  cleanupTempProjects();
});

describe("bun dev", () => {
  test("generates the Bun API entry with absolute imports and runtime options", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const code = renderBunEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: {
        prefix: "/v1",
        storage: {
          name: "s3",
          runtimes: ["bun", "node"],
          module: "@vultro/storage-s3",
          exportName: "createS3Storage",
          create: () => () => {
            throw new Error("not used");
          },
          options: { bucket: "play" },
        },
      },
      bun: { port: 3000, hostname: "127.0.0.1", dataDir: join(rootDir, ".vultro") },
      mode: "dev",
    });

    expect(code).toContain('import { createBunRuntime } from "@vultro/runtime-bun";');
    expect(code).toContain(
      'import { createS3Storage as __vultroStorage } from "@vultro/storage-s3";',
    );
    expect(code).toContain('storage: __vultroStorage({"bucket":"play"})');
    expect(code).toContain(`from "${join(rootDir, "convex/schema.ts")}"`);
    expect(code).toContain(`from "${join(rootDir, "convex/messages.ts")}"`);
    expect(code).toContain('"messages": __module_0');
    expect(code).toContain('prefix: "/v1"');
    expect(code).toContain(`dataDir: ${JSON.stringify(join(rootDir, ".vultro"))}`);
    // The dev entry only exports the runtime, called directly by Vite middleware.
    expect(code).toContain("export { runtime };");
    expect(code).not.toContain("Bun.serve");
    expect(code).not.toContain("unix:");
  });

  test("writeBunEntry writes to node_modules/.vultro/bun-entry.ts", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const entryPath = writeBunEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      bun: { port: 3000, hostname: "127.0.0.1", dataDir: join(rootDir, ".vultro") },
      mode: "dev",
    });

    expect(entryPath).toBe(join(rootDir, "node_modules/.vultro/bun-entry.ts"));
  });

  test("build mode generates a TCP server that serves dist/client", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const code = renderBunEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: { prefix: "/v1" },
      bun: { port: 3000, hostname: "0.0.0.0", dataDir: join(rootDir, ".vultro") },
      mode: "build",
    });

    // The build artifact listens on TCP and never references the dev Unix socket.
    expect(code).not.toContain("unix:");
    expect(code).toContain("port: Number(process.env.PORT ?? 3000)");
    expect(code).toContain('hostname: process.env.HOST ?? "0.0.0.0"');
    // Static assets are read from dist/client next to dist/server.
    expect(code).toContain('const clientRoot = new URL("../client/", import.meta.url);');
    expect(code).toContain(
      'return new Response(Bun.file(new URL("index.html", clientRoot)));',
    );
    // The data directory must not be hardcoded from the build machine.
    expect(code).toContain('process.env.VULTRO_DATA_DIR ?? "./.vultro"');
  });

  test("decides by API prefix whether to forward to Bun", () => {
    expect(shouldProxyToVultro("/v1/api/query", "/v1")).toBe(true);
    expect(shouldProxyToVultro("/v1/_sync/1", "/v1")).toBe(true);
    expect(shouldProxyToVultro("/v1/health", "/v1")).toBe(true);
    expect(shouldProxyToVultro("/v1", "/v1")).toBe(true);
    // Page assets and Vite HMR are not forwarded.
    expect(shouldProxyToVultro("/", "/v1")).toBe(false);
    expect(shouldProxyToVultro("/assets/index.js", "/v1")).toBe(false);
    expect(shouldProxyToVultro("/vite-hmr", "/v1")).toBe(false);
  });
});
