import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  RESOLVED_VIRTUAL_ENTRY_ID,
  VIRTUAL_ENTRY_ID,
  listConvexSourceFiles,
  renderVirtualEntry,
  workerFirstRoutes,
} from "../src/entry.ts";
import {
  cleanupTempProjects,
  createTempProject,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

/**
 * Unit tests for the virtual entry: they only verify "static scan + string
 * generation" and never start Vite. The real dev / build chain is covered by the
 * plugin integration tests and the `vite build` acceptance run.
 */

afterEach(() => {
  cleanupTempProjects();
});

describe("virtual:vultro/entry", () => {
  test("scanning convex/ skips _generated, tests and config files", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(rootDir, "convex/messages.test.ts", "export const x = 1;\n");
    writeProjectFile(rootDir, "convex/convex.config.ts", "export default {};\n");
    // auth.config.ts only describes identity providers and must not be loaded as a
    // function module.
    writeProjectFile(
      rootDir,
      "convex/auth.config.ts",
      'throw new Error("auth.config must not be loaded");\n',
    );
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );
    writeProjectFile(rootDir, "convex/admin/users.ts", "export const value = 1;\n");

    const files = listConvexSourceFiles(join(rootDir, "convex")).map((file) =>
      file
        .slice(join(rootDir, "convex").length + 1)
        .split("\\")
        .join("/"),
    );

    expect(files).toEqual(["admin/users.ts", "messages.ts", "schema.ts"]);
  });

  test("the entry references schema / modules / components and carries the runtime options", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const code = renderVirtualEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: { prefix: "/v1", docstore: "d1" },
    });

    expect(code).toContain('import { createRuntime } from "@vultro/runtime-cf";');
    expect(code).toContain('import __schema from "/convex/schema.ts";');
    expect(code).toContain('import * as __module_0 from "/convex/messages.ts";');
    // Components are no longer registered by _generated/components.ts: the entry
    // generates the static registration from the manifest.
    expect(code).toContain("const components = {};");
    expect(code).toContain('"messages": __module_0');
    expect(code).toContain('prefix: "/v1"');
    expect(code).toContain('docstore: "d1"');
    expect(code).toContain("export const VultroDO = runtime.VultroDO;");
    expect(code).toContain("export default runtime.worker;");
    // Test / config files never become modules.
    expect(code).not.toContain("messages.test");
    expect(code).not.toContain("convex.config");
  });

  test("run_worker_first expands with the API prefix", () => {
    expect(workerFirstRoutes("/v1")).toContain("/v1/api/*");
    expect(workerFirstRoutes("/v1")).toContain("/v1/health");
    expect(workerFirstRoutes("/v1")).toContain("/v1/.well-known/*");
    expect(workerFirstRoutes("")).toContain("/api/*");
    expect(workerFirstRoutes("")).toContain("/.well-known/*");
    // A trailing slash is not doubled.
    expect(workerFirstRoutes("/")).toContain("/api/*");
    // A missing leading slash / mixed forms also normalize to "/v1" and never
    // produce "v1/api/*".
    for (const prefix of ["v1", "v1/", "/v1/"]) {
      expect(workerFirstRoutes(prefix)).toContain("/v1/api/*");
      expect(workerFirstRoutes(prefix)).not.toContain("v1/api/*");
    }
  });

  test("the storage backend selector generates the import and createRuntime options", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const code = renderVirtualEntry({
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
          options: { bucket: "vultro-play" },
        },
      },
    });

    expect(code).toContain(
      'import { createS3Storage as __vultroStorage } from "@vultro/storage-s3";',
    );
    expect(code).toContain('storage: __vultroStorage({"bucket":"vultro-play"})');
  });

  test("the docStore backend selector generates the runtime import and createRuntime options", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const code = renderVirtualEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: {
        docStore: {
          name: "sqlite",
          runtimes: ["cloudflare", "cloud", "bun", "node"],
          module: "@vultro/docstore-sqlite",
          exportName: "sqliteStore",
          create: () => {
            throw new Error("not used");
          },
        },
      },
    });

    expect(code).toContain('import "@vultro/docstore-sqlite/runtime";');
    expect(code).toContain(
      'import { sqliteStore as __vultroDocStore } from "@vultro/docstore-sqlite";',
    );
    expect(code).toContain("docStore: __vultroDocStore({})");
  });

  test("frameworkEntry composes a default export: inside the prefix goes to the runtime, outside to the custom entry", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "src/index.ts",
      "export default { fetch() { return new Response('custom api'); } };\n",
    );

    const code = renderVirtualEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: { prefix: "/v1" },
      frameworkEntry: join(rootDir, "src/index.ts"),
    });

    // Composed entry: import the custom framework file and split routes by prefix.
    // Paths follow the business modules and become Vite root absolute forms
    // (/src/index.ts).
    expect(code).toContain('import __vultroFramework from "/src/index.ts";');
    expect(code).toContain('const __vultroRoutePrefix = "/v1";');
    expect(code).toContain("runtime.worker.fetch(request");
    expect(code).toContain("handler.call(__vultroFramework, request, env, ctx)");
    // The DO exports are unaffected: wrangler bindings still work.
    expect(code).toContain("export const VultroDO = runtime.VultroDO;");
    // It no longer exports runtime.worker directly but a composed object.
    expect(code).not.toContain("export default runtime.worker;");
  });

  test("frameworkEntry rejects a prefix that normalizes to empty", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "src/index.ts",
      "export default { fetch() { return new Response('custom api'); } };\n",
    );

    // "/" normalizes to an empty string: generating anyway would concatenate "//"
    // and leak `/api/*` to the custom entry, so this fails during generation.
    for (const prefix of ["/", "///", "", "  "]) {
      expect(() =>
        renderVirtualEntry({
          rootDir,
          convexDir: join(rootDir, "convex"),
          entryOptions: { prefix },
          frameworkEntry: join(rootDir, "src/index.ts"),
        }),
      ).toThrow(/prefix/);
    }

    // A non-empty prefix written with a slash is still valid and the generated mount
    // point normalizes to "/v1".
    const code = renderVirtualEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: { prefix: "/v1/" },
      frameworkEntry: join(rootDir, "src/index.ts"),
    });
    expect(code).toContain('const __vultroRoutePrefix = "/v1";');
  });

  test("the dev id starts with \\0 so it is never treated as a real file", () => {
    expect(VIRTUAL_ENTRY_ID).toBe("virtual:vultro/entry");
    expect(RESOLVED_VIRTUAL_ENTRY_ID.startsWith("\0")).toBe(true);
  });
});
