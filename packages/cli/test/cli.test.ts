import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  cleanupTempProjects,
  createTempDir,
  createTempProject,
  writeStandardProject,
} from "./helpers.ts";

afterEach(() => {
  cleanupTempProjects();
});

const ENTRY = join(import.meta.dir, "../src/index.ts");

function runCli(
  args: string[],
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
) {
  return spawnSync(process.execPath, [ENTRY, ...args], {
    cwd,
    encoding: "utf8",
    env,
  });
}

describe("vultro CLI 入口", () => {
  test("--version 输出包名与版本", () => {
    const result = runCli(["--version"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("@vultro/cli");
  });

  test("默认英文，--lang zh 切换中文", () => {
    const env = { ...process.env };
    delete env.VULTRO_LANG;
    const english = runCli(["--help"], process.cwd(), env);
    expect(english.status).toBe(0);
    expect(english.stdout).toContain("Usage: vultro");
    expect(english.stdout).toContain("Commands:");

    const chinese = runCli(["--lang", "zh", "--help"], process.cwd(), {
      ...env,
      VULTRO_LANG: "en",
    });
    expect(chinese.status).toBe(0);
    expect(chinese.stdout).toContain("用法：vultro");
    expect(chinese.stdout).toContain("命令：");
  });

  test("create 在无 VULTRO_LANG 时默认英文", () => {
    const parent = createTempDir();
    const app = join(parent, "english-app");
    const env = { ...process.env };
    delete env.VULTRO_LANG;
    const result = runCli(["create", app, "--no-install"], process.cwd(), env);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Created project");
    expect(result.stdout).toContain("Next steps:");
  });

  test("未知命令返回退出码 2", () => {
    const result = runCli(["definitely-not-a-command"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("未知命令");
  });

  test("create / init 命令可以脚手架化项目", () => {
    const parent = createTempDir();
    const app = join(parent, "my-app");
    const create = runCli([
      "create",
      app,
      "--template",
      "todo",
      "--runtime",
      "bun",
      "--no-install",
    ]);
    expect(create.status).toBe(0);
    expect(create.stdout).toContain("创建项目");
    expect(existsSync(join(app, "package.json"))).toBe(true);
    expect(existsSync(join(app, "src/App.tsx"))).toBe(true);

    const initRoot = createTempDir();
    const init = runCli(["init", initRoot, "--runtime", "node", "--no-install"]);
    expect(init.status).toBe(0);
    expect(init.stdout).toContain("初始化 Vultro");
    expect(existsSync(join(initRoot, "vultro.config.ts"))).toBe(true);
    expect(existsSync(join(initRoot, "convex/schema.ts"))).toBe(true);
  });

  test("create --help 输出模板与运行时选项", () => {
    const result = runCli(["create", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--template");
    expect(result.stdout).toContain("--runtime");
  });

  test("codegen / check 的端到端流程", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const codegen = runCli(["codegen", rootDir, "--typecheck", "disable"], rootDir);
    expect(codegen.status).toBe(0);
    expect(codegen.stdout).toContain("生成完成");
    expect(existsSync(join(rootDir, "convex/_generated/api.d.ts"))).toBe(true);

    const check = runCli(["check", "--json", "--no-typecheck"], rootDir);
    expect(check.status).toBe(0);

    const report = JSON.parse(check.stdout) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
    };
    expect(report.ok).toBe(true);
    expect(report.checks.find((item) => item.id === "codegen")?.status).toBe("ok");
  });
});
