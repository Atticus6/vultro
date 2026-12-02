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
 * `runtime: "bun"` 的开发链路：Bun 入口生成 + Vite 代理配置。
 * 真实子进程 / E2E 由 `bun scripts/e2e.ts` 在手工切换 runtime 后覆盖。
 */

afterEach(() => {
  cleanupTempProjects();
});

describe("bun dev", () => {
  test("生成 Bun API 入口：绝对路径 import + runtime 选项", () => {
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
      bun: { port: 3000, hostname: "127.0.0.1", dataDir: join(rootDir, ".vultro") },
      mode: "dev",
      socketPath: join(rootDir, "node_modules/.vultro/dev.sock"),
    });

    expect(code).toContain(
      'import { createBunHandler, createBunRuntime } from "@vultro/bun";',
    );
    expect(code).toContain(`from "${join(rootDir, "convex/schema.ts")}"`);
    expect(code).toContain(`from "${join(rootDir, "convex/messages.ts")}"`);
    expect(code).toContain('"messages": __module_0');
    expect(code).toContain('prefix: "/v1"');
    expect(code).toContain(`dataDir: ${JSON.stringify(join(rootDir, ".vultro"))}`);
    expect(code).toContain(
      `unix: ${JSON.stringify(join(rootDir, "node_modules/.vultro/dev.sock"))}`,
    );
    expect(code).toContain("Bun.serve");
  });

  test("writeBunEntry 写到 node_modules/.vultro/bun-entry.ts", () => {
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
      socketPath: join(rootDir, "node_modules/.vultro/dev.sock"),
    });

    expect(entryPath).toBe(join(rootDir, "node_modules/.vultro/bun-entry.ts"));
  });

  test("build 模式生成 TCP 服务器并托管 dist/client", () => {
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

    // 构建产物监听 TCP，不引用 dev 的 Unix socket。
    expect(code).not.toContain("unix:");
    expect(code).toContain("port: Number(process.env.PORT ?? 3000)");
    expect(code).toContain('hostname: process.env.HOST ?? "0.0.0.0"');
    // 静态资源从 dist/server 旁边的 dist/client 读取。
    expect(code).toContain('const clientRoot = new URL("../client/", import.meta.url);');
    expect(code).toContain(
      'return new Response(Bun.file(new URL("index.html", clientRoot)));',
    );
    // 数据目录不能在构建机写死。
    expect(code).toContain('process.env.VULTRO_DATA_DIR ?? "./.vultro"');
  });

  test("按 API 前缀判断是否转发到 Bun", () => {
    expect(shouldProxyToVultro("/v1/api/query", "/v1")).toBe(true);
    expect(shouldProxyToVultro("/v1/_sync/1", "/v1")).toBe(true);
    expect(shouldProxyToVultro("/v1/health", "/v1")).toBe(true);
    expect(shouldProxyToVultro("/v1", "/v1")).toBe(true);
    // 页面资源、Vite HMR 不转发。
    expect(shouldProxyToVultro("/", "/v1")).toBe(false);
    expect(shouldProxyToVultro("/assets/index.js", "/v1")).toBe(false);
    expect(shouldProxyToVultro("/vite-hmr", "/v1")).toBe(false);
  });
});
