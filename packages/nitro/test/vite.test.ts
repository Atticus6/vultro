/** Nitro Vite 包装插件白名单与默认环境变量的回归测试。 */
import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { build, resolveConfig } from "vite";
import { nitro } from "../src/vite.ts";

/** 判断 candidate 是否等于 target 或是其父目录。 */
function isSameOrAncestor(candidate: string, target: string): boolean {
  return (
    target === candidate ||
    target.startsWith(
      candidate.endsWith(sep) ? candidate : `${candidate}${sep}`,
    )
  );
}

function fsPlugin() {
  const plugin = nitro().find(
    (candidate) => candidate.name === "vultro:nitro-fs-allow",
  );
  if (!plugin) throw new Error("缺少 fs 白名单插件");
  return plugin;
}

describe("vultro nitro vite plugin", () => {
  test("只收集 Nitro 与 Vultro 运行时依赖目录，不暴露整个 Bun 缓存", async () => {
    const previousCache = process.env.BUN_INSTALL_CACHE_DIR;
    let cacheSandbox: string | undefined;
    try {
      cacheSandbox = mkdtempSync(join(tmpdir(), "vultro-bun-cache-"));
      process.env.BUN_INSTALL_CACHE_DIR = join(cacheSandbox, "cache");
      const plugin = fsPlugin();
      const hook = plugin.config as unknown as (
        config: { root: string; server: Record<string, never> },
        env: { command: string; mode: string },
      ) => Promise<{ server: { fs: { allow: string[] } } }>;
      const result = await hook(
        { root: process.cwd(), server: {} },
        { command: "serve", mode: "development" },
      );
      const allow = result.server.fs.allow;
      expect(allow).toContain(process.cwd());
      expect(allow.some((dir) => dir.endsWith("/node_modules/nitro"))).toBe(
        true,
      );
      expect(allow.some((dir) => dir.endsWith("/node_modules/convex"))).toBe(
        true,
      );
      expect(allow.some((dir) => dir.endsWith("/packages/core"))).toBe(true);
      const cacheRoot = resolve(process.env.BUN_INSTALL_CACHE_DIR);
      // 缓存目录本身及其任何祖先都不能进入白名单，只允许具体依赖子目录。
      for (const dir of allow.map((value) => resolve(value))) {
        expect(isSameOrAncestor(dir, cacheRoot)).toBe(false);
      }
    } finally {
      if (cacheSandbox) {
        rmSync(cacheSandbox, { recursive: true, force: true });
      }
      if (previousCache === undefined) {
        delete process.env.BUN_INSTALL_CACHE_DIR;
      } else {
        process.env.BUN_INSTALL_CACHE_DIR = previousCache;
      }
    }
  });

  test("configResolved 只在未显式配置时补 VITE_CONVEX_URL", async () => {
    const previousDefault = process.env.VULTRO_CONVEX_URL_DEFAULT;
    const previousUrl = process.env.VITE_CONVEX_URL;
    const roots: string[] = [];
    try {
      process.env.VULTRO_CONVEX_URL_DEFAULT = "/convex";
      delete process.env.VITE_CONVEX_URL;
      const root = mkdtempSync(join(tmpdir(), "vultro-vite-env-"));
      roots.push(root);

      const config = await resolveConfig(
        {
          root,
          mode: "production",
          configFile: false,
          envDir: root,
          plugins: [fsPlugin()],
        },
        "build",
      );
      expect(config.env.VITE_CONVEX_URL).toBe("/convex");

      writeFileSync(
        join(root, ".env.production"),
        "VITE_CONVEX_URL=https://explicit.example.com\n",
        "utf8",
      );
      const withEnv = await resolveConfig(
        {
          root,
          mode: "production",
          configFile: false,
          envDir: root,
          plugins: [fsPlugin()],
        },
        "build",
      );
      expect(withEnv.env.VITE_CONVEX_URL).toBe("https://explicit.example.com");

      const buildRoot = mkdtempSync(join(tmpdir(), "vultro-vite-build-"));
      roots.push(buildRoot);
      mkdirSync(join(buildRoot, "src"), { recursive: true });
      writeFileSync(
        join(buildRoot, "index.html"),
        '<script type="module" src="/src/main.js"></script>',
      );
      writeFileSync(
        join(buildRoot, "src/main.js"),
        "console.log(import.meta.env.VITE_CONVEX_URL);",
      );
      await build({
        root: buildRoot,
        mode: "production",
        configFile: false,
        envDir: buildRoot,
        plugins: [fsPlugin()],
        logLevel: "silent",
      });
      const assets = readdirSync(join(buildRoot, "dist/assets"));
      const asset = assets.find((file) => file.endsWith(".js"));
      expect(asset).toBeDefined();
      const output = readFileSync(
        join(buildRoot, "dist/assets", asset!),
        "utf8",
      );
      expect(output).toContain("/convex");
      expect(output).not.toContain("undefined");
    } finally {
      for (const root of roots) {
        rmSync(root, { recursive: true, force: true });
      }
      if (previousDefault === undefined) {
        delete process.env.VULTRO_CONVEX_URL_DEFAULT;
      } else {
        process.env.VULTRO_CONVEX_URL_DEFAULT = previousDefault;
      }
      if (previousUrl === undefined) delete process.env.VITE_CONVEX_URL;
      else process.env.VITE_CONVEX_URL = previousUrl;
    }
  });
});
