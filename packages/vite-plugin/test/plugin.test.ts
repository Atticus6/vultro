import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Plugin, ResolvedConfig, ViteDevServer } from "vite";
import { vultro } from "../src/index.ts";
import {
  cleanupTempProjects,
  createTempProject,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

/**
 * 插件的集成测试：不启动真实 Vite server，而是直接调用插件的
 * `configResolved` / `configureServer` 钩子，并伪造 watcher / moduleGraph。
 *
 * 这样测试仍然覆盖了真实链路：临时 Convex 项目 → 子进程 codegen → 生成
 * `convex/_generated/*` → watcher 事件触发第二轮生成。
 */

afterEach(() => {
  cleanupTempProjects();
  delete process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH;
});

/** 伪造 Vite dev server 里插件用到的最小面。 */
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
    // 新增 / 删除模块后插件会重启 dev server，让 Worker 环境重建虚拟入口。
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

/** 构造最小 ResolvedConfig；插件只读取 root / command / logger。 */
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

/** 轮询直到条件成立；避免依赖固定 sleep 时长造成偶发失败。 */
async function waitUntil(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const startedAt = Date.now();
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("等待条件超时");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("@vultro/vite-plugin", () => {
  test("启动时生成一次，新增 / 删除模块后自动重新生成", async () => {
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

    // 启动生成完成：API 中已有 messages 模块。
    expect(generatedCount).toBe(1);
    expect(readGenerated(rootDir, "api.d.ts")).toContain('"messages"');
    expect(fake.listenerCount()).toBe(1);

    // 新增模块 → 触发 codegen → api.d.ts 出现 todos。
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

    // `_generated/` 的变化不能触发递归生成。
    const before = generatedCount;
    fake.emit("change", join(rootDir, "convex/_generated/api.js"));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(generatedCount).toBe(before);

    // 删除模块 → 生成文件里也移除。
    rmSync(join(rootDir, "convex/todos.ts"));
    fake.emit("unlink", join(rootDir, "convex/todos.ts"));

    await waitUntil(() => generatedCount >= 3);
    expect(readGenerated(rootDir, "api.d.ts")).not.toContain('"todos"');
    expect(fake.restartCalls()).toBeGreaterThan(0);
  }, 20_000);

  test("读取 vultro.config.ts 的元数据并按其 convexDir 定位项目", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    const markerPath = join(rootDir, "config-loaded.txt");

    // 模拟 `@vultro/runtime-cf/config` 的 defineConfig：默认导出普通配置对象，
    // 元数据挂在不可枚举的 `__vultro` 上。标记文件用来证明插件确实执行了它。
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

  test("config 钩子把 run_worker_first 注入 wrangler 配置", async () => {
    const rootDir = createTempProject();
    const wrangler = {
      name: "play",
      assets: { html_handling: "auto-trailing-slash" } as Record<string, unknown>,
    };
    const configObject = {
      wrangler,
      __vultro: {
        rootDir,
        convexDir: join(rootDir, "convex"),
        entryPath: "virtual:vultro/entry",
        entryOptions: { prefix: "/v1", docstore: "d1" },
        generatedEntry: true,
      },
    };
    const { config } = createFakeConfig(rootDir);

    const plugin = vultro({ config: configObject }) as unknown as {
      config: (
        userConfig: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<unknown>;
    };

    await plugin.config({ root: rootDir }, { command: "serve", mode: "development" });

    expect(wrangler.assets.run_worker_first).toContain("/v1/api/*");
    expect(wrangler.assets.run_worker_first).toContain("/v1/health");
    // 不应注入无前缀版本。
    expect(wrangler.assets.run_worker_first).not.toContain("/api/*");
    expect(process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH).toBe(
      "node_modules/.vultro/vultro-wrangler.jsonc",
    );
    void config;
  });

  test("frameworkEntry 模式下关闭 SPA 回退，静态资源走 assets-first", async () => {
    const rootDir = createTempProject();
    const wrangler = {
      name: "play",
      assets: {
        html_handling: "auto-trailing-slash",
        // 用户可能沿用 SPA app 的配置；frameworkEntry 模式必须覆盖。
        not_found_handling: "single-page-application",
      } as Record<string, unknown>,
    };
    const configObject = {
      wrangler,
      __vultro: {
        rootDir,
        convexDir: join(rootDir, "convex"),
        entryPath: "virtual:vultro/entry",
        entryOptions: { prefix: "/v1" },
        generatedEntry: true,
        frameworkEntry: join(rootDir, "src/server.ts"),
      },
    };
    const { config } = createFakeConfig(rootDir);

    const plugin = vultro({ config: configObject }) as unknown as {
      config: (
        userConfig: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<unknown>;
    };

    await plugin.config({ root: rootDir }, { command: "serve", mode: "development" });

    // SPA 回退会把自定义入口的页面路由吞成 index.html，必须改为 none：
    // 未命中静态文件的请求落到 Worker，由 frameworkEntry 按 prefix 拆分。
    expect(wrangler.assets.not_found_handling).toBe("none");
    // Vultro 的前缀路由仍然保持 worker-first。
    expect(wrangler.assets.run_worker_first).toContain("/v1/api/*");
    expect(wrangler.assets.run_worker_first).toContain("/v1/health");
    // 不应使用「所有请求先进 Worker」的模式——静态资源保持 assets-first。
    expect(wrangler.assets.run_worker_first).not.toBe(true);
    void config;
  });

  test("config 钩子直接读取 vultro.config.ts，不依赖 vite.config import", async () => {
    const rootDir = createTempProject();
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
    ) as { main: string; assets: { run_worker_first: string[] } };
    expect(written.main).toBe("virtual:vultro/entry");
    expect(written.assets.run_worker_first).toContain("/v1/api/*");
    expect(process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH).toBe(
      "node_modules/.vultro/vultro-wrangler.jsonc",
    );
  });

  test("runtime 不是 cloudflare 时禁用 @cloudflare/vite-plugin", async () => {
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

    // 名称保留，方便排障；钩子被替换成 no-op，等价于插件不存在。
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

  test("cloudflare 运行时保留 @cloudflare/vite-plugin", async () => {
    const rootDir = createTempProject();
    const transform = () => undefined;
    const cloudflarePlugin = { name: "vite-plugin-cloudflare", transform };
    const configObject = {
      runtime: "cloudflare",
      wrangler: { name: "play", main: "index.js" },
      __vultro: {
        rootDir,
        convexDir: join(rootDir, "convex"),
        runtime: "cloudflare",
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

  test("没有 convex/ 目录时静默跳过，不注册 watcher", async () => {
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

  test("构建模式在 buildStart 生成，关闭时跳过", async () => {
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

  test("生成失败只上报，不抛出（dev 模式）", async () => {
    const rootDir = createTempProject();
    // 没有 schema 时 codegen 会按预期失败。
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
    // dev 模式下应吞掉错误并继续提供服务。
    await plugin.configureServer(fake.server as unknown as ViteDevServer);

    expect(errors).toHaveLength(1);
    expect(logs.some((line) => line.startsWith("error:"))).toBe(true);
  }, 20_000);
});
