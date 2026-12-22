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
  test("聊天室模板，生成可运行的 Vite + Nitro 项目", async () => {
    const root = join(createTempDir(), "my-app");
    const result = await createProject({
      dir: root,
      runtime: "node",
      packageManager: "bun",
      install: false,
      codegen: false,
      workspace: true,
    });

    expect(result.files).toContain("package.json");
    expect(result.files).toContain("AGENTS.md");
    expect(result.files).toContain(".agents/skills/vultro-dev/SKILL.md");
    expect(result.files).toContain(".agents/skills/vultro-functions/SKILL.md");
    expect(existsSync(join(root, "convex/schema.ts"))).toBe(true);
    expect(existsSync(join(root, "convex/messages.ts"))).toBe(true);
    const app = readFileSync(join(root, "src/App.tsx"), "utf8");
    expect(app).toContain('autoComplete="nickname"');
    expect(app).toContain('type="file"');
    expect(app).toContain("useQuery(api.messages.list)");
    expect(existsSync(join(root, "convex/http.ts"))).toBe(true);
    expect(existsSync(join(root, "convex/todos.ts"))).toBe(false);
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

    const viteConfig = readFileSync(join(root, "vite.config.ts"), "utf8");
    expect(viteConfig).toContain("react()");
    // 生成的 vite.config 使用 @vultro/nitro 包装的插件，由插件内部处理 fs.allow。
    expect(viteConfig).toContain('from "@vultro/nitro/vite"');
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
    expect(pkg.devDependencies.miniflare).toMatch(/^\^/);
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
    ).rejects.toThrow(/is not empty/);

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

  test("默认写入依赖版本范围，供独立项目安装", async () => {
    const root = join(createTempDir(), "published-app");
    await createProject({
      dir: root,
      runtime: "bun",
      template: "chat",
      packageManager: "bun",
      install: false,
      codegen: false,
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
  test("保留已有 AGENTS.md 规则与自定义技能，重复 init 不重复追加", async () => {
    const root = createTempDir();
    const agents = join(root, "AGENTS.md");
    const skillDir = join(root, ".agents/skills/vultro-dev");
    const skill = join(skillDir, "SKILL.md");
    const existing = "# 项目约定\n\n保留这段内容。\n";
    writeFileSync(agents, existing);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(skill, "# 自定义工作流\n");
    const options = { dir: root, install: false, codegen: false } as const;
    const result = await initProject(options);
    const updated = readFileSync(agents, "utf8");
    expect(updated.startsWith(existing)).toBe(true);
    expect(updated).toContain("<!-- vultro:agents:start -->");
    expect(readFileSync(skill, "utf8")).toBe("# 自定义工作流\n");
    expect(result.warnings.join("\n")).toContain(".agents/skills/vultro-dev/SKILL.md");
    expect((await initProject(options)).files).toEqual([]);
    expect(readFileSync(agents, "utf8")).toBe(updated);
  });

  test("重新 init 会升级旧版后端脚本，并保留自定义命令", async () => {
    const root = createTempDir();
    const packagePath = join(root, "package.json");
    writeFileSync(
      packagePath,
      JSON.stringify({
        scripts: {
          "dev:vultro": "vultro dev",
          "build:vultro": "vultro build --out-dir backend",
        },
      }),
    );
    const options = { dir: root, install: false, codegen: false } as const;
    await initProject(options);
    expect(readJson(packagePath).scripts["dev:vultro"]).toBe("vultro dev --bun");
    await initProject({ ...options, runtime: "cloudflare" });
    expect(readJson(packagePath).scripts["dev:vultro"]).toBe("vultro dev --cloudflare");
    expect((await initProject(options)).files).toEqual([]);
    expect(readJson(packagePath).scripts["build:vultro"]).toBe(
      "vultro build --out-dir backend",
    );
  });

  test("重新选择运行时会同步更新脚手架生成的 dev 和 build 命令", async () => {
    const root = createTempDir();
    const packagePath = join(root, "package.json");
    writeFileSync(
      packagePath,
      JSON.stringify({
        scripts: {
          "dev:vultro": "vultro dev --bun",
          "build:vultro": "vultro build",
        },
      }),
    );
    const options = { dir: root, install: false, codegen: false } as const;
    await initProject(options);
    expect(readJson(packagePath).scripts["build:vultro"]).toBe(
      "vultro build --runtime bun",
    );
    await initProject({ ...options, runtime: "cloudflare" });
    const { scripts } = readJson(packagePath);
    expect(scripts["dev:vultro"]).toBe("vultro dev --cloudflare");
    expect(scripts["build:vultro"]).toBe("vultro build --runtime cloudflare");
  });

  test("保留已有函数和脚本，只补齐缺失配置与依赖", async () => {
    const root = createTempDir();
    mkdirSync(join(root, "convex"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify(
        {
          name: "existing-app",
          scripts: { dev: "next dev", build: "next build" },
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
    expect(existsSync(join(root, "vite.config.ts"))).toBe(false);
    expect(existsSync(join(root, "nitro.config.ts"))).toBe(false);
    expect(existsSync(join(root, "tsconfig.json"))).toBe(false);
    expect(readFileSync(join(root, "convex/custom.ts"), "utf8")).toContain("value = 1");
    expect(existsSync(join(root, "convex/messages.ts"))).toBe(false);

    const pkg = readJson(join(root, "package.json"));
    expect(pkg.scripts.dev).toBe("next dev");
    expect(pkg.scripts.build).toBe("next build");
    expect(pkg.scripts.codegen).toBe("vultro codegen");
    expect(pkg.dependencies["@vultro/core"]).toMatch(/^\^/);
    expect(pkg.devDependencies["@vultro/cli"]).toMatch(/^\^/);
    expect(result.integration).toBe("standalone");
    expect(pkg.scripts["dev:vultro"]).toBe("vultro dev --node");
    expect(pkg.scripts["build:vultro"]).toBe("vultro build --runtime node");
    expect(pkg.devDependencies.nitro).toBeUndefined();
    expect(pkg.devDependencies.vite).toBeUndefined();
    expect(pkg.devDependencies["@vultro/nitro"]).toBeUndefined();
  });

  test("空目录 init 会生成聊天室后端", async () => {
    const root = createTempDir();
    const result = await initProject({
      dir: root,
      runtime: "bun",
      packageManager: "bun",
      install: false,
      codegen: false,
    });

    expect(existsSync(join(root, "convex/schema.ts"))).toBe(true);
    expect(existsSync(join(root, "convex/messages.ts"))).toBe(true);
    expect(result.integration).toBe("standalone");
    expect(readJson(join(root, "package.json")).scripts["dev:vultro"]).toBe(
      "vultro dev --bun",
    );
    expect(result.files).toContain("convex/schema.ts");
    expect(result.files).toContain("convex/http.ts");
  });

  test("只有既有 schema 的项目也不会混入聊天室表和路由", async () => {
    const root = createTempDir();
    const schema = 'export default { tables: "existing" };\n';
    mkdirSync(join(root, "convex"));
    writeFileSync(join(root, "convex/schema.ts"), schema);
    await initProject({ dir: root, install: false, codegen: false });
    expect(readFileSync(join(root, "convex/schema.ts"), "utf8")).toBe(schema);
    expect(existsSync(join(root, "convex/messages.ts"))).toBe(false);
    expect(existsSync(join(root, "convex/http.ts"))).toBe(false);
  });

  test("合并已有 Nitro 模块，不覆盖 preset、开发脚本和 Vite 配置，重复 init 幂等", async () => {
    const root = createTempDir();
    const configPath = join(root, "nitro.config.ts");
    const viteConfig = "// 用户自己的配置\nexport default {};\n";
    writeFileSync(join(root, "vite.config.ts"), viteConfig);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "nitro-app",
        dependencies: { nitro: "catalog:" },
        scripts: { dev: "vite dev", build: "vite build" },
      }),
    );
    writeFileSync(
      configPath,
      `// 原有配置
import { defineConfig } from "nitro";
export default defineConfig({
  preset: "bun",
  modules: ["./existing-module"],
  routeRules: { "/": { prerender: true } },
});
`,
    );
    const options = {
      dir: root,
      runtime: "cloudflare",
      install: false,
      codegen: false,
      force: true,
      workspace: true,
    } as const;
    const result = await initProject(options);
    const config = readFileSync(configPath, "utf8");
    expect(result.integration).toBe("nitro");
    expect(config).toContain('import { vultroNitro } from "@vultro/nitro"');
    expect(config).toContain('vultroNitro({ prefix: "/convex" })');
    expect(config).toContain('"./existing-module"');
    expect(config).toContain('preset: "bun"');
    expect(config).toContain('routeRules: { "/": { prerender: true } }');
    expect(readFileSync(join(root, "vite.config.ts"), "utf8")).toBe(viteConfig);
    const pkg = readJson(join(root, "package.json"));
    expect(pkg.scripts.dev).toBe("vite dev");
    expect(pkg.scripts.build).toBe("vite build");
    expect(pkg.scripts["dev:vultro"]).toBeUndefined();
    expect(pkg.scripts["build:vultro"]).toBeUndefined();
    expect(pkg.devDependencies["@vultro/nitro"]).toBe("workspace:*");
    expect((await initProject(options)).files).toEqual([]);
    expect(readFileSync(configPath, "utf8")).toBe(config);
  });

  test("已有 Nitro 依赖但没有配置时，只生成模块配置", async () => {
    const root = createTempDir();
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { nitro: "catalog:" } }),
    );
    const result = await initProject({ dir: root, install: false, codegen: false });
    expect(result.integration).toBe("nitro");
    const config = readFileSync(join(root, "nitro.config.ts"), "utf8");
    expect(config).toContain('modules: [vultroNitro({ prefix: "/convex" })]');
    expect(config).not.toContain("preset:");
    expect(existsSync(join(root, "vite.config.ts"))).toBe(false);
  });

  test("动态模块配置只提示手动合并", async () => {
    const root = createTempDir();
    const source = 'export default { modules: process.env.MODULES?.split(",") };\n';
    writeFileSync(join(root, "nitro.config.mjs"), source);
    const result = await initProject({
      dir: root,
      install: false,
      codegen: false,
      force: true,
    });
    expect(result.warnings.join("\n")).toContain("modules");
    expect(readFileSync(join(root, "nitro.config.mjs"), "utf8")).toBe(source);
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
