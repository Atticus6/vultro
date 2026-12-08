import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin, ResolvedConfig, ViteDevServer } from "vite";
import { toCloudflareConfig } from "@vultro/core/config";
import { vultro } from "../src/index.ts";
import {
  cleanupTempProjects,
  createTempProject,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

/**
 * Plugin integration tests: instead of starting a real Vite server they call the
 * plugin's `configResolved` / `configureServer` hooks directly and fake the
 * watcher / moduleGraph.
 *
 * The tests still exercise the real chain: temporary Convex project → child-process
 * codegen → generated `convex/_generated/*` → watcher event triggers a second
 * generation.
 */

afterEach(() => {
  cleanupTempProjects();
  delete process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH;
});

/** Fakes the minimal surface of a Vite dev server that the plugin uses. */
function createFakeServer() {
  type Listener = (event: string, file: string) => void;
  const listeners = new Set<Listener>();

  const watcher = {
    add() {
      return watcher;
    },
    on(event: string, listener: Listener) {
      if (event === "all") listeners.add(listener);
      return watcher;
    },
    off(event: string, listener: Listener) {
      if (event === "all") listeners.delete(listener);
      return watcher;
    },
  };

  let restartCalls = 0;
  const server = {
    watcher,
    moduleGraph: {
      getModuleById: () => undefined,
      invalidateModule: () => {},
    },
    httpServer: undefined,
    // After adding / removing modules the plugin restarts the dev server so the
    // Worker environment rebuilds the virtual entry.
    restart: async () => {
      restartCalls++;
    },
  };

  return {
    server,
    restartCalls: () => restartCalls,
    emit(event: string, file: string) {
      for (const listener of listeners) listener(event, file);
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

/** Builds a minimal ResolvedConfig; the plugin only reads root / command / logger. */
function createFakeConfig(root: string, command: "serve" | "build" = "serve") {
  const logs: string[] = [];
  const config = {
    root,
    command,
    mode: "development",
    logLevel: "silent",
    logger: {
      info: (message: string) => logs.push(`info:${message}`),
      warn: (message: string) => logs.push(`warn:${message}`),
      error: (message: string) => logs.push(`error:${message}`),
      debug: () => {},
    },
  } as unknown as ResolvedConfig;
  return { config, logs };
}

function readGenerated(rootDir: string, fileName: string): string {
  return readFileSync(join(rootDir, "convex/_generated", fileName), "utf8");
}

/** Polls until the condition holds, so fixed sleeps cannot cause flaky failures. */
async function waitUntil(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const startedAt = Date.now();
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("timed out waiting for the condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("@vultro/vite-plugin", () => {
  test("generates once on startup and regenerates after modules are added / removed", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const fake = createFakeServer();
    const { config } = createFakeConfig(rootDir);
    let generatedCount = 0;

    const plugin = vultro({
      debounceMs: 10,
      onGenerated: () => {
        generatedCount++;
      },
    }) as unknown as {
      configResolved: (resolved: ResolvedConfig) => void;
      configureServer: (server: ViteDevServer) => Promise<void>;
    };

    plugin.configResolved(config);
    await plugin.configureServer(fake.server as unknown as ViteDevServer);

    // Startup generation is done: the API already contains the messages module.
    expect(generatedCount).toBe(1);
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"messages"');
    expect(fake.listenerCount()).toBe(1);

    // Add a module → triggers codegen → todos appears in api.d.ts.
    writeProjectFile(
      rootDir,
      "convex/todos.ts",
      `import { query } from "./_generated/server";

export const list = query({
  args: {},
  handler: async (ctx) => ctx.db.query("messages").collect(),
});
`,
    );
    fake.emit("add", join(rootDir, "convex/todos.ts"));

    await waitUntil(() => generatedCount >= 2);
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"todos"');

    // Changes inside `_generated/` must not trigger recursive generation.
    const before = generatedCount;
    fake.emit("change", join(rootDir, "convex/_generated/api.js"));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(generatedCount).toBe(before);

    // Remove the module → it disappears from the generated files too.
    rmSync(join(rootDir, "convex/todos.ts"));
    fake.emit("unlink", join(rootDir, "convex/todos.ts"));

    await waitUntil(() => generatedCount >= 3);
    expect(readGenerated(rootDir, "api.d.ts")).not.toContain('"todos"');
    expect(fake.restartCalls()).toBeGreaterThan(0);
  }, 20_000);

  test("reads vultro.config.ts metadata and locates the project by its convexDir", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    const markerPath = join(rootDir, "config-loaded.txt");

    // Mimics `defineConfig` from `@vultro/runtime-cf/config`: the default export is
    // a plain config object and the metadata sits on a non-enumerable `__vultro`.
    // The marker file proves the plugin really executed it.
    writeProjectFile(
      rootDir,
      "vultro.config.ts",
      `import { writeFileSync } from "node:fs";

const config = {
  worker: { name: "probe", compatibilityDate: "2026-01-01" },
};
Object.defineProperty(config, "__vultro", {
  value: {
    rootDir: ${JSON.stringify(rootDir)},
    convexDir: ${JSON.stringify(join(rootDir, "convex"))},
    entryPath: ${JSON.stringify(join(rootDir, "convex/_generated/worker.ts"))},
    generatedEntry: true,
  },
  enumerable: false,
});
writeFileSync(${JSON.stringify(markerPath)}, "ok");
export default config;
`,
    );

    const fake = createFakeServer();
    const { config } = createFakeConfig(rootDir);
    let generatedCount = 0;

    const plugin = vultro({
      debounceMs: 10,
      onGenerated: () => {
        generatedCount++;
      },
    }) as unknown as {
      configResolved: (resolved: ResolvedConfig) => void;
      configureServer: (server: ViteDevServer) => Promise<void>;
    };

    plugin.configResolved(config);
    await plugin.configureServer(fake.server as unknown as ViteDevServer);

    expect(existsSync(markerPath)).toBe(true);
    expect(generatedCount).toBe(1);
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"messages"');
  }, 20_000);

  test("toCloudflareConfig converts the wrangler shape into the v2 config", () => {
    const wrangler = {
      name: "play",
      account_id: "account",
      compatibility_date: "2026-11-23",
      compatibility_flags: ["nodejs_compat"],
      main: "virtual:vultro/entry",
      assets: {
        html_handling: "auto-trailing-slash",
        not_found_handling: "single-page-application",
      },
      durable_objects: {
        bindings: [
          { name: "VULTRO_DO", class_name: "VultroDO" },
          { name: "VULTRO_SYNC_DO", class_name: "VultroSyncDO" },
        ],
      },
      r2_buckets: [{ binding: "VULTRO_R2", bucket_name: "vultro-play-storage" }],
      d1_databases: [{ binding: "VULTRO_D1", database_name: "vultro-play" }],
      vars: { VULTRO_SYNC_SHARDS: "4" },
    };
    const metadata = {
      rootDir: "/tmp/play",
      convexDir: "/tmp/play/convex",
      entryPath: "virtual:vultro/entry",
      entryOptions: { prefix: "/v1" },
      generatedEntry: true,
      runtime: "cloudflare" as const,
    };
    const config = { wrangler, __vultro: metadata };

    const converted = toCloudflareConfig(config as never) as {
      accountId: string;
      worker: {
        name: string;
        entrypoint: string;
        compatibilityFlags: string[];
        assets: { notFoundHandling: string; runWorkerFirst: string[] };
        env: Record<string, unknown>;
        exports: Record<string, unknown>;
      };
    };

    expect(converted.accountId).toBe("account");
    expect(converted.worker.name).toBe("play");
    expect(converted.worker.entrypoint).toBe("virtual:vultro/entry");
    expect(converted.worker.compatibilityFlags).toContain("nodejs_compat");
    expect(converted.worker.assets.notFoundHandling).toBe("single-page-application");
    expect(converted.worker.assets.runWorkerFirst).toContain("/v1/api/*");
    expect(converted.worker.assets.runWorkerFirst).toContain("/v1/health");
    // Prefix-less forms must never be injected.
    expect(converted.worker.assets.runWorkerFirst).not.toContain("/api/*");
    // Bindings become typed objects, and vars become text bindings.
    expect(converted.worker.env.VULTRO_DO).toEqual({
      type: "durable-object",
      worker: "play",
      exportName: "VultroDO",
    });
    expect(converted.worker.env.VULTRO_R2).toEqual({
      type: "r2",
      name: "vultro-play-storage",
    });
    expect(converted.worker.env.VULTRO_D1).toEqual({
      type: "d1",
      name: "vultro-play",
    });
    expect(converted.worker.env.VULTRO_SYNC_SHARDS).toEqual({
      type: "text",
      value: "4",
    });
    expect(converted.worker.exports.VultroDO).toEqual({
      type: "durable-object",
      storage: "sqlite",
    });
  });

  test("frameworkEntry mode keeps assets-first, so the SPA fallback is dropped", () => {
    const wrangler = {
      name: "play",
      assets: {
        html_handling: "auto-trailing-slash",
        // A user may carry over the config of an SPA app; frameworkEntry mode has to
        // override it.
        not_found_handling: "single-page-application",
      },
    };
    const metadata = {
      rootDir: "/tmp/play",
      convexDir: "/tmp/play/convex",
      entryPath: "virtual:vultro/entry",
      entryOptions: { prefix: "/v1" },
      generatedEntry: true,
      frameworkEntry: "/tmp/play/src/server.ts",
      runtime: "cloudflare" as const,
    };

    const converted = toCloudflareConfig({
      wrangler,
      __vultro: metadata,
    } as never) as {
      worker: { assets: { notFoundHandling: string; runWorkerFirst: string[] } };
    };

    // An SPA fallback would swallow the custom entry's page routes into index.html,
    // so it has to become none: requests that miss a static file fall through to the
    // Worker where frameworkEntry splits them by prefix.
    expect(converted.worker.assets.notFoundHandling).toBe("none");
    expect(converted.worker.assets.runWorkerFirst).toContain("/v1/api/*");
  });

  test("falls back to the v1 hand-off when the plugin major is unknown", async () => {
    // Outside the repo on purpose: an in-repo temp project would walk up into the
    // hoisted node_modules and detect the real v2 install.
    const rootDir = mkdtempSync(join(tmpdir(), "vultro-no-plugin-"));
    mkdirSync(join(rootDir, "convex"), { recursive: true });
    writeProjectFile(
      rootDir,
      "vultro.config.ts",
      `const config = {
  wrangler: {
    name: "play",
    compatibility_date: "2026-11-23",
    main: "virtual:vultro/entry",
    assets: { html_handling: "auto-trailing-slash" },
  },
};
Object.defineProperty(config, "__vultro", {
  value: {
    rootDir: ${JSON.stringify(rootDir)},
    convexDir: ${JSON.stringify(join(rootDir, "convex"))},
    entryPath: "virtual:vultro/entry",
    entryOptions: { prefix: "/v1" },
    generatedEntry: true,
    runtime: "cloudflare",
  },
});
export default config;
`,
    );

    const plugin = vultro() as unknown as {
      config: (
        userConfig: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<unknown>;
    };

    await plugin.config({ root: rootDir }, { command: "serve", mode: "development" });

    // Without a resolvable plugin version the historical wrangler hand-off is kept,
    // so an older install never loses its config.
    expect(existsSync(join(rootDir, "node_modules/.vultro/vultro-wrangler.jsonc"))).toBe(
      true,
    );
    expect(process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH).toBe(
      "node_modules/.vultro/vultro-wrangler.jsonc",
    );
    expect(existsSync(join(rootDir, "cloudflare.config.ts"))).toBe(false);
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("a v2 plugin install writes cloudflare.config.ts and no wrangler file", async () => {
    const rootDir = createTempProject();
    writeProjectFile(
      rootDir,
      "node_modules/@cloudflare/vite-plugin/package.json",
      JSON.stringify({
        name: "@cloudflare/vite-plugin",
        version: "2.0.0-rc.10",
        main: "index.js",
      }),
    );
    writeProjectFile(
      rootDir,
      "node_modules/@cloudflare/vite-plugin/index.js",
      "export default {};\n",
    );
    writeProjectFile(
      rootDir,
      "vultro.config.ts",
      `const config = {
  wrangler: {
    name: "play",
    compatibility_date: "2026-11-23",
    main: "virtual:vultro/entry",
    assets: { html_handling: "auto-trailing-slash" },
  },
};
Object.defineProperty(config, "__vultro", {
  value: {
    rootDir: ${JSON.stringify(rootDir)},
    convexDir: ${JSON.stringify(join(rootDir, "convex"))},
    entryPath: "virtual:vultro/entry",
    entryOptions: { prefix: "/v1" },
    generatedEntry: true,
    runtime: "cloudflare",
  },
});
export default config;
`,
    );

    const plugin = vultro() as unknown as {
      config: (
        userConfig: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<unknown>;
    };

    await plugin.config({ root: rootDir }, { command: "serve", mode: "development" });

    const written = readFileSync(join(rootDir, "cloudflare.config.ts"), "utf8");
    // The dev flag is added at load time, so the committed file stays
    // production-safe and identical before and after a build.
    expect(written).toContain('process.env.NODE_ENV !== "production"');
    expect(written).toContain("VULTRO_TRUST_LOCALHOST");
    expect(written).toContain('"runWorkerFirst"');
    expect(existsSync(join(rootDir, "node_modules/.vultro/vultro-wrangler.jsonc"))).toBe(
      false,
    );
    expect(process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH).toBeUndefined();
  });

  test("a v1 plugin install keeps the wrangler config hand-off", async () => {
    const rootDir = createTempProject();
    // Simulate an app that still pins plugin v1: detection resolves this manifest.
    writeProjectFile(
      rootDir,
      "node_modules/@cloudflare/vite-plugin/package.json",
      JSON.stringify({
        name: "@cloudflare/vite-plugin",
        version: "1.70.2",
        main: "index.js",
      }),
    );
    writeProjectFile(
      rootDir,
      "node_modules/@cloudflare/vite-plugin/index.js",
      "export default {};\n",
    );
    writeProjectFile(
      rootDir,
      "vultro.config.ts",
      `const config = {
  wrangler: {
    name: "play",
    compatibility_date: "2026-11-23",
    main: "virtual:vultro/entry",
    assets: { html_handling: "auto-trailing-slash" },
  },
};
Object.defineProperty(config, "__vultro", {
  value: {
    rootDir: ${JSON.stringify(rootDir)},
    convexDir: ${JSON.stringify(join(rootDir, "convex"))},
    entryPath: "virtual:vultro/entry",
    entryOptions: { prefix: "/v1" },
    generatedEntry: true,
    runtime: "cloudflare",
  },
});
export default config;
`,
    );

    const plugin = vultro() as unknown as {
      config: (
        userConfig: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<unknown>;
    };

    await plugin.config({ root: rootDir }, { command: "serve", mode: "development" });

    const written = JSON.parse(
      readFileSync(join(rootDir, "node_modules/.vultro/vultro-wrangler.jsonc"), "utf8"),
    ) as {
      assets: { run_worker_first: string[]; not_found_handling?: string };
      vars: Record<string, string>;
    };
    expect(written.assets.run_worker_first).toContain("/v1/api/*");
    expect(written.vars.VULTRO_TRUST_LOCALHOST).toBe("true");
    expect(process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH).toBe(
      "node_modules/.vultro/vultro-wrangler.jsonc",
    );
    // v1 must not also emit the v2 file.
    expect(existsSync(join(rootDir, "cloudflare.config.ts"))).toBe(false);
  });

  test("disables @cloudflare/vite-plugin when the runtime is not cloudflare", async () => {
    const rootDir = createTempProject();
    const cloudflarePlugin = {
      name: "vite-plugin-cloudflare",
      config: () => undefined,
      configResolved: () => undefined,
      configureServer: () => undefined,
      buildStart: () => undefined,
      transform: () => undefined,
    };
    const configObject = {
      runtime: "bun",
      bun: {},
      __vultro: {
        rootDir,
        convexDir: join(rootDir, "convex"),
        runtime: "bun",
        entryPath: "virtual:vultro/entry",
        entryOptions: { prefix: "/v1" },
        generatedEntry: true,
      },
    };

    const plugin = vultro({ config: configObject }) as unknown as {
      config: (
        userConfig: { root: string; plugins: unknown[] },
        env: { command: "build"; mode: string },
      ) => Promise<unknown>;
    };

    await plugin.config(
      { root: rootDir, plugins: [cloudflarePlugin] },
      { command: "build", mode: "production" },
    );

    // The name is kept for troubleshooting; the hooks become no-ops, equivalent to
    // the plugin not existing.
    expect(cloudflarePlugin.name).toBe("vite-plugin-cloudflare");
    for (const hook of [
      cloudflarePlugin.config,
      cloudflarePlugin.configResolved,
      cloudflarePlugin.configureServer,
      cloudflarePlugin.buildStart,
      cloudflarePlugin.transform,
    ]) {
      expect(typeof hook).toBe("function");
      expect(hook()).toBeUndefined();
    }
  });

  test("keeps @cloudflare/vite-plugin for the cloudflare runtime", async () => {
    const rootDir = createTempProject();
    const transform = () => undefined;
    const cloudflarePlugin = { name: "vite-plugin-cloudflare", transform };
    const configObject = {
      runtime: "cloudflare" as const,
      wrangler: { name: "play", main: "index.js" },
      __vultro: {
        rootDir,
        convexDir: join(rootDir, "convex"),
        runtime: "cloudflare" as const,
        entryPath: "virtual:vultro/entry",
        entryOptions: { prefix: "/v1" },
        generatedEntry: true,
      },
    };

    const plugin = vultro({ config: configObject }) as unknown as {
      config: (
        userConfig: { root: string; plugins: unknown[] },
        env: { command: "build"; mode: string },
      ) => Promise<unknown>;
    };

    await plugin.config(
      { root: rootDir, plugins: [cloudflarePlugin] },
      { command: "build", mode: "production" },
    );

    expect(cloudflarePlugin.transform).toBe(transform);
  });

  test("skips silently and registers no watcher when there is no convex/ directory", async () => {
    const rootDir = createTempProject();
    rmSync(join(rootDir, "convex"), { recursive: true, force: true });

    const fake = createFakeServer();
    const { config, logs } = createFakeConfig(rootDir);
    let generatedCount = 0;

    const plugin = vultro({
      onGenerated: () => {
        generatedCount++;
      },
    }) as unknown as {
      configResolved: (resolved: ResolvedConfig) => void;
      configureServer: (server: ViteDevServer) => Promise<void>;
    };

    plugin.configResolved(config);
    await plugin.configureServer(fake.server as unknown as ViteDevServer);

    expect(generatedCount).toBe(0);
    expect(fake.listenerCount()).toBe(0);
    expect(logs).toHaveLength(0);
  });

  test("build mode generates during buildStart and skips when disabled", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    const { config } = createFakeConfig(rootDir, "build");

    const enabled = vultro({}) as unknown as {
      configResolved: (resolved: ResolvedConfig) => void;
      buildStart: () => Promise<void>;
    };
    enabled.configResolved(config);
    await enabled.buildStart();
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"messages"');

    let called = false;
    const disabled = vultro({
      build: false,
      onGenerated: () => {
        called = true;
      },
    }) as unknown as {
      configResolved: (resolved: ResolvedConfig) => void;
      buildStart: () => Promise<void>;
    };
    disabled.configResolved(config);
    await disabled.buildStart();
    expect(called).toBe(false);
  }, 20_000);

  test("a failed generation is only reported, not thrown (dev mode)", async () => {
    const rootDir = createTempProject();
    // Without a schema, codegen fails as expected.
    writeProjectFile(rootDir, "convex/messages.ts", `export const value = 1;\n`);

    const fake = createFakeServer();
    const { config, logs } = createFakeConfig(rootDir);
    const errors: unknown[] = [];

    const plugin = vultro({
      onError: (error) => errors.push(error),
    }) as unknown as {
      configResolved: (resolved: ResolvedConfig) => void;
      configureServer: (server: ViteDevServer) => Promise<void>;
    };

    plugin.configResolved(config);
    // Dev mode swallows the error and keeps serving.
    await plugin.configureServer(fake.server as unknown as ViteDevServer);

    expect(errors).toHaveLength(1);
    expect(logs.some((line) => line.startsWith("error:"))).toBe(true);
  }, 20_000);
});
