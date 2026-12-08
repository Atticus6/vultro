import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  canResolveProjectDependencies,
  createProject,
  detectPackageManager,
  initProject,
  packageManagerCommands,
  sanitizePackageName,
} from "../src/scaffold.ts";
import { cleanupTempProjects, createTempDir, createTempProject } from "./helpers.ts";

afterEach(() => {
  cleanupTempProjects();
});

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("vultro create", () => {
  test("the minimal template generates a runnable backend project", async () => {
    const root = join(createTempDir(), "my-app");
    const result = await createProject({
      dir: root,
      runtime: "node",
      template: "minimal",
      packageManager: "bun",
      install: false,
      codegen: false,
    });

    expect(result.files).toContain("package.json");
    expect(existsSync(join(root, "convex/schema.ts"))).toBe(true);
    expect(existsSync(join(root, "convex/messages.ts"))).toBe(true);
    expect(existsSync(join(root, "test/messages.test.ts"))).toBe(true);
    expect(existsSync(join(root, "index.html"))).toBe(true);

    const pkg = readJson(join(root, "package.json"));
    expect(pkg.name).toBe("my-app");
    expect(pkg.scripts.dev).toBe("vultro dev");
    expect(pkg.dependencies["@vultro/runtime-node"]).toBeTruthy();
    expect(pkg.devDependencies["@vultro/cli"]).toBeTruthy();
    expect(pkg.devDependencies["@vultro/vite-plugin"]).toBeTruthy();
    expect(pkg.devDependencies["@vultro/test"]).toBeTruthy();

    const config = readFileSync(join(root, "vultro.config.ts"), "utf8");
    expect(config).toContain('runtime: "node"');
    expect(config).toContain('prefix: "/v1"');
    expect(readFileSync(join(root, "vite.config.ts"), "utf8")).toContain("vultro()");
  });

  test("the todo template includes the React page and plugin dependency", async () => {
    const root = join(createTempDir(), "todo-app");
    await createProject({
      dir: root,
      runtime: "bun",
      template: "todo",
      packageManager: "bun",
      install: false,
      codegen: false,
    });

    expect(existsSync(join(root, "src/App.tsx"))).toBe(true);
    expect(existsSync(join(root, "convex/todos.ts"))).toBe(true);
    const pkg = readJson(join(root, "package.json"));
    expect(pkg.dependencies.react).toBeTruthy();
    expect(pkg.dependencies["@vultro/runtime-bun"]).toBeTruthy();
    expect(pkg.devDependencies["@vitejs/plugin-react"]).toBeTruthy();
    expect(pkg.devDependencies["@vultro/vite-plugin"]).toBeTruthy();
    expect(readFileSync(join(root, "vite.config.ts"), "utf8")).toContain("react()");
  });

  test("the cloudflare runtime generates the CF dependencies and config", async () => {
    const root = join(createTempDir(), "cf-app");
    await createProject({
      dir: root,
      runtime: "cloudflare",
      template: "minimal",
      packageManager: "bun",
      install: false,
      codegen: false,
    });

    const pkg = readJson(join(root, "package.json"));
    expect(pkg.dependencies["@vultro/runtime-cf"]).toBeTruthy();
    expect(pkg.devDependencies["@cloudflare/vite-plugin"]).toBeTruthy();
    expect(pkg.devDependencies.wrangler).toBeTruthy();
    expect(readFileSync(join(root, "vultro.config.ts"), "utf8")).toContain(
      'runtime: "cloudflare"',
    );
    expect(readFileSync(join(root, "vite.config.ts"), "utf8")).toContain(
      "cloudflare()",
    );
  });

  test("a non-empty directory is rejected by default and --force keeps unknown files", async () => {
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

  test("codegen is not run accidentally when dependencies are not installed", async () => {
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
  test("keeps existing functions and scripts while filling in Vultro config", async () => {
    const root = createTempProject();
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

    expect(existsSync(join(root, "vultro.config.ts"))).toBe(true);
    expect(existsSync(join(root, "vite.config.ts"))).toBe(true);
    expect(existsSync(join(root, "tsconfig.json"))).toBe(true);
    expect(readFileSync(join(root, "convex/custom.ts"), "utf8")).toContain("value = 1");
    expect(existsSync(join(root, "convex/messages.ts"))).toBe(false);

    const pkg = readJson(join(root, "package.json"));
    expect(pkg.scripts.dev).toBe("next dev");
    expect(pkg.scripts.codegen).toBe("vultro codegen");
    expect(pkg.dependencies["@vultro/core"]).toBeTruthy();
    expect(pkg.dependencies["@vultro/runtime-node"]).toBeTruthy();
    expect(pkg.devDependencies["@vultro/vite-plugin"]).toBeTruthy();
    expect(result.warnings.some((warning) => warning.includes("scripts.dev"))).toBe(
      true,
    );
  });

  test("init in an empty directory generates the starter schema / messages", async () => {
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
    expect(
      readJson(join(root, "package.json")).dependencies["@vultro/runtime-bun"],
    ).toBeTruthy();
    expect(result.files).toContain("convex/schema.ts");
  });

  test("--force only overwrites config files carrying the generated marker", async () => {
    const root = createTempDir();
    writeFileSync(
      join(root, "vultro.config.ts"),
      '// Generated by `vultro`. Edit freely.\nexport default { runtime: "node" };\n',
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

    expect(readFileSync(join(root, "vultro.config.ts"), "utf8")).toContain(
      'runtime: "cloudflare"',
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
  test("package name sanitizing and package manager commands", () => {
    expect(sanitizePackageName("My App!")).toBe("my-app");
    expect(sanitizePackageName("---")).toBe("vultro-app");
    expect(packageManagerCommands("bun").exec).toBe("bunx");
    expect(packageManagerCommands("npm").install.display).toBe("npm install");
  });

  test("lockfiles win over the user agent", () => {
    const root = createTempDir();
    mkdirSync(join(root, "node_modules"), { recursive: true });
    writeFileSync(join(root, "pnpm-lock.yaml"), "", "utf8");
    expect(detectPackageManager(root, "bun/1.4.5")).toBe("pnpm");
  });

  test("a temporary directory is not mistaken for installed dependencies", () => {
    expect(canResolveProjectDependencies(createTempDir())).toBe(false);
  });
});
