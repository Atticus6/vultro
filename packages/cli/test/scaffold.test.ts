import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  canResolveProjectDependencies,
  createProject,
  detectPackageManager,
  initProject,
  packageManagerCommands,
  sanitizePackageName,
} from "../src/scaffold.ts";

/**
 * 临时项目放在 `packages/cli/.tmp` 而不是系统临时目录：
 * 用户模块可能向上查找仓库根 node_modules 的依赖，便于后续扩展真实 codegen 测试。
 */
const TMP_ROOT = join(import.meta.dir, "../.tmp");
const created: string[] = [];

function createTempDir(): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  const directory = mkdtempSync(join(TMP_ROOT, "dir-"));
  created.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("vultro create", () => {
  test("只保留 todo 模板，生成可运行的 Vite + Nitro 项目", async () => {
    const root = join(createTempDir(), "my-app");
    const result = await createProject({
      dir: root,
      runtime: "node",
      packageManager: "bun",
      install: false,
      codegen: false,
    });

    expect(result.files).toContain("package.json");
    expect(existsSync(join(root, "convex/schema.ts"))).toBe(true);
    expect(existsSync(join(root, "convex/todos.ts"))).toBe(true);
    // 生成项目有自己的连接入口，页面和样式要与仓库的 Todo 演示保持一致。
    const demoDir = join(import.meta.dir, "../../../plays/demo/app");
    const demoMain = readFileSync(join(demoDir, "main.tsx"), "utf8");
    const demoPage = demoMain
      .slice(demoMain.indexOf("function messageOf("), demoMain.indexOf("const container ="))
      .trim()
      .replace("function App()", "export default function App()");
    expect(readFileSync(join(root, "src/App.tsx"), "utf8")).toContain(demoPage);
    expect(readFileSync(join(root, "src/styles.css"), "utf8")).toBe(
      readFileSync(join(demoDir, "styles.css"), "utf8"),
    );
    expect(existsSync(join(root, "vultro.config.ts"))).toBe(false);
    expect(existsSync(join(root, "convex/messages.ts"))).toBe(false);
    expect(existsSync(join(root, "index.html"))).toBe(true);
    expect(existsSync(join(root, "nitro.config.ts"))).toBe(true);

    const pkg = readJson(join(root, "package.json"));
    expect(pkg.name).toBe("my-app");
    expect(pkg.scripts.dev).toBe("vultro codegen --typecheck disable && vite dev");
    expect(pkg.scripts.build).toBe("vultro codegen --typecheck disable && vite build");
    expect(pkg.devDependencies["@types/bun"]).toBeUndefined();
    expect(readJson(join(root, "tsconfig.json")).compilerOptions.types).toEqual([
      "node",
      "vite/client",
    ]);
    expect(pkg.dependencies["@vultro/core"]).toBe("workspace:*");
    expect(pkg.dependencies.convex).toBe("catalog:");
    expect(pkg.dependencies.react).toBe("catalog:");
    expect(pkg.devDependencies["@vultro/cli"]).toBe("workspace:*");
    expect(pkg.devDependencies["@vultro/nitro"]).toBe("workspace:*");
    expect(pkg.devDependencies["@vultro/test"]).toBeUndefined();

    expect(readFileSync(join(root, "vite.config.ts"), "utf8")).toContain("react()");
    expect(readFileSync(join(root, "nitro.config.ts"), "utf8")).toContain(
      'preset: "node-server"',
    );
  });

  test("cloudflare 运行时使用 cloudflare-module 预设和 Worker 配置", async () => {
    const root = join(createTempDir(), "cf-app");
    await createProject({
      dir: root,
      runtime: "cloudflare",
      packageManager: "bun",
      install: false,
      codegen: false,
    });

    expect(readFileSync(join(root, "nitro.config.ts"), "utf8")).toContain(
      'preset: "cloudflare-module"',
    );
    const pkg = readJson(join(root, "package.json"));
    expect(pkg.scripts.dev).toBe("vultro codegen --typecheck disable && vite dev");
    expect(pkg.scripts.build).toBe("vultro codegen --typecheck disable && vite build");
    expect(pkg.scripts.typecheck).toBe("tsc --noEmit");
    expect(pkg.devDependencies["@types/bun"]).toBeUndefined();
    expect(pkg.devDependencies.miniflare).toBe("catalog:");
    expect(readJson(join(root, "tsconfig.json")).compilerOptions.types).toEqual([
      "node",
      "vite/client",
    ]);
  });

  test("非空目录默认被拒绝，--force 可覆盖生成文件但保留未知文件", async () => {
    const root = createTempDir();
    writeFileSync(join(root, "keep.txt"), "keep", "utf8");
    writeFileSync(join(root, "package.json"), '{"name":"old"}\n', "utf8");

    await expect(
      createProject({
        dir: root,
        install: false,
        codegen: false,
      }),
    ).rejects.toThrow(/不是空目录/);

    const result = await createProject({
      dir: root,
      install: false,
      codegen: false,
      force: true,
    });
    expect(existsSync(join(root, "keep.txt"))).toBe(true);
    expect(readJson(join(root, "package.json")).name).not.toBe("old");
    expect(result.files).toContain("package.json");
  });

  test("workspace: false 时写入已发版版本号而不是 workspace 协议", async () => {
    const root = join(createTempDir(), "published-app");
    await createProject({
      dir: root,
      runtime: "bun",
      template: "todo",
      packageManager: "bun",
      install: false,
      codegen: false,
      workspace: false,
    });

    const pkg = readJson(join(root, "package.json"));
    expect(pkg.scripts.dev).toBe(
      "vultro codegen --typecheck disable && bun --bun vite dev",
    );
    expect(pkg.scripts.build).toBe(
      "vultro codegen --typecheck disable && bun --bun vite build",
    );
    expect(pkg.dependencies["@vultro/core"]).toMatch(/^\^/);
    expect(pkg.dependencies.convex).toMatch(/^\^/);
    expect(pkg.dependencies.react).toMatch(/^\^/);
    expect(pkg.devDependencies["@vultro/cli"]).toMatch(/^\^/);
    expect(pkg.devDependencies.vite).toMatch(/^\^/);
  });

  test("依赖未安装时不会误执行 codegen", async () => {
    const root = join(createTempDir(), "no-deps");
    const result = await createProject({
      dir: root,
      install: false,
      codegen: true,
    });
    expect(result.generated).toBe(false);
    expect(existsSync(join(root, "convex/_generated"))).toBe(false);
  });
});

describe("vultro init", () => {
  test("保留已有函数和脚本，只补齐缺失配置与依赖", async () => {
    const root = createTempDir();
    mkdirSync(join(root, "convex"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify(
        {
          name: "existing-app",
          scripts: { dev: "next dev" },
          dependencies: { convex: "^1.50.0", next: "^15.0.0" },
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(root, "convex/schema.ts"),
      'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
      "utf8",
    );
    writeFileSync(join(root, "convex/custom.ts"), "export const value = 1;\n", "utf8");

    const result = await initProject({
      dir: root,
      runtime: "node",
      packageManager: "bun",
      install: false,
      codegen: false,
    });

    expect(existsSync(join(root, "vultro.config.ts"))).toBe(false);
    expect(existsSync(join(root, "vite.config.ts"))).toBe(true);
    expect(existsSync(join(root, "nitro.config.ts"))).toBe(true);
    expect(existsSync(join(root, "tsconfig.json"))).toBe(true);
    expect(readFileSync(join(root, "convex/custom.ts"), "utf8")).toContain("value = 1");
    expect(existsSync(join(root, "convex/todos.ts"))).toBe(false);

    const pkg = readJson(join(root, "package.json"));
    expect(pkg.scripts.dev).toBe("next dev");
    expect(pkg.scripts.codegen).toBe("vultro codegen");
    expect(pkg.dependencies["@vultro/core"]).toBeTruthy();
    expect(result.warnings.some((warning) => warning.includes("scripts.dev"))).toBe(
      true,
    );
  });

  test("空目录 init 会生成 todo starter", async () => {
    const root = createTempDir();
    const result = await initProject({
      dir: root,
      runtime: "bun",
      packageManager: "bun",
      install: false,
      codegen: false,
    });

    expect(existsSync(join(root, "convex/schema.ts"))).toBe(true);
    expect(existsSync(join(root, "convex/todos.ts"))).toBe(true);
    expect(readFileSync(join(root, "nitro.config.ts"), "utf8")).toContain(
      'preset: "bun"',
    );
    expect(result.files).toContain("convex/schema.ts");
  });

  test("--force 只覆盖带生成标记的配置文件", async () => {
    const root = createTempDir();
    writeFileSync(
      join(root, "nitro.config.ts"),
      "// Generated by `vultro`. Edit freely.\nexport default {};\n",
      "utf8",
    );
    writeFileSync(
      join(root, "vite.config.ts"),
      "// 用户自己的配置\nexport default {};\n",
      "utf8",
    );

    const result = await initProject({
      dir: root,
      runtime: "cloudflare",
      packageManager: "bun",
      install: false,
      codegen: false,
      force: true,
    });

    expect(readFileSync(join(root, "nitro.config.ts"), "utf8")).toContain(
      'preset: "cloudflare-module"',
    );
    expect(readFileSync(join(root, "vite.config.ts"), "utf8")).toContain(
      "用户自己的配置",
    );
    expect(result.warnings.some((warning) => warning.includes("vite.config.ts"))).toBe(
      true,
    );
  });
});

describe("scaffolding helpers", () => {
  test("包名归一化与包管理器命令", () => {
    expect(sanitizePackageName("My App!")).toBe("my-app");
    expect(sanitizePackageName("---")).toBe("vultro-app");
    expect(packageManagerCommands("bun").exec).toBe("bunx");
    expect(packageManagerCommands("npm").install.display).toBe("npm install");
  });

  test("已有 lockfile 优先于 user agent", () => {
    const root = createTempDir();
    mkdirSync(join(root, "node_modules"), { recursive: true });
    writeFileSync(join(root, "pnpm-lock.yaml"), "", "utf8");
    expect(detectPackageManager(root, "bun/1.5.0")).toBe("pnpm");
  });

  test("临时目录不会被误判为已安装依赖", () => {
    expect(canResolveProjectDependencies(createTempDir())).toBe(false);
  });
});
