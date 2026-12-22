#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { runRulesCommand } from "./agent-rules.ts";
import { parseArgs, UsageError, type CliOptions } from "./args.ts";
import { localize } from "./i18n.ts";
import { mcpOptionsFromCli, runMcp } from "./mcp.ts";
import { runBuild } from "./build.ts";
import { runDev } from "./dev.ts";
import { runStartCommand } from "./start.ts";
import { runCreateCommand, runInitCommand } from "./scaffold.ts";
import {
  componentsManifestPath,
  renderComponentsManifest,
  renderGeneratedFiles,
  type GeneratedFile,
} from "./codegen-content.ts";
import {
  findModulePathConflicts,
  findProjectDir,
  loadProject,
  ProjectError,
} from "./project.ts";
import { runTypecheck, type TypecheckResult } from "./typecheck.ts";

/**
 * Implementation of `vultro codegen`.
 *
 * Flow:
 * 1. Find the project and its schema;
 * 2. Load the modules under `convex/` and read their function metadata;
 * 3. Generate the five files under `_generated/`;
 * 4. Decide by the `--typecheck` policy whether to run a typecheck.
 */

export type FileStatus = "created" | "updated" | "unchanged";

export interface GeneratedFileStatus {
  fileName: string;
  status: FileStatus;
}

export interface CodegenResult {
  rootDir: string;
  convexDir: string;
  files: GeneratedFileStatus[];
  typecheck?: TypecheckResult;
}

/** Runs codegen and returns a structured result reusable by check / tests. */
export async function generate(
  options: CliOptions,
  runtime: { refreshModules?: boolean; moduleVersion?: string | number } = {},
): Promise<CodegenResult> {
  // Remember whether server.js existed before bootstrapping: if not, this run
  // created it, so it must be reported as created rather than unchanged.
  const rootDir = findProjectDir(options.dir);
  const serverExisted = existsSync(join(rootDir, "convex", "_generated", "server.js"));

  const project = await loadProject({
    dir: rootDir,
    // `_generated/server.js` may not exist on the first codegen run; a minimal
    // file is written first so user modules can be imported.
    bootstrapGeneratedServer: true,
    // Long-lived processes (the Vite plugin) must clear the cache to see fresh
    // sources; a one-shot CLI run keeps the default on for consistent behavior.
    refreshModules: runtime.refreshModules,
    ...(runtime.moduleVersion !== undefined
      ? { moduleVersion: runtime.moduleVersion }
      : {}),
  });

  if (project.moduleErrors.length > 0) {
    throw new ProjectError(
      [
        localize(
          "The following modules failed to load; cannot generate a complete api:",
          "以下模块加载失败，无法生成完整的 api：",
        ),
        ...project.moduleErrors.map(
          (error) => `  - ${error.relativePath}: ${error.message}`,
        ),
      ].join("\n"),
    );
  }

  if (!project.schemaPath) {
    throw new ProjectError(
      localize(
        "convex/schema.ts was not found. The Vultro runtime needs a schema to assign table numbers and indexes.",
        "没有找到 convex/schema.ts。Vultro 运行时需要 schema 才能分配表号和索引。",
      ),
    );
  }

  if (project.schema.tables.size === 0) {
    throw new ProjectError(
      localize(
        "convex/schema.ts does not define any tables. Declare tables with defineSchema({ ... }).",
        "convex/schema.ts 没有定义任何表。请先使用 defineSchema({ ... }) 声明表。",
      ),
    );
  }

  const conflicts = findModulePathConflicts(project.modules);
  if (conflicts.length > 0) {
    throw new ProjectError(
      [
        localize(
          "Module path conflicts prevent api generation:",
          "模块路径冲突，无法生成 api：",
        ),
        ...conflicts.map((line) => `  - ${line}`),
      ].join("\n"),
    );
  }

  const generated = renderGeneratedFiles(project, {
    staticApi: options.staticApi,
    staticDataModel: options.staticDataModel,
  });
  const files = writeGeneratedFiles(project.convexDir, generated);

  // The component manifest is a build-time artifact: it goes into the hidden
  // `node_modules/.vultro/` directory next to the convex project root, not into
  // `_generated/` (matching Convex's own generated file list). Vite entries /
  // custom entries read it from there.
  const manifestPath = componentsManifestPath(project.convexDir);
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, renderComponentsManifest(project));

  if (!serverExisted) {
    const server = files.find((file) => file.fileName === "server.js");
    if (server) server.status = "created";
  }

  let typecheck: TypecheckResult | undefined;
  if (options.typecheck !== "disable") {
    typecheck = runTypecheck(project.rootDir);
  }

  return {
    rootDir: project.rootDir,
    convexDir: project.convexDir,
    files,
    typecheck,
  };
}

/**
 * Writes the generated content into `convex/_generated/`.
 *
 * Files are only written when content changes, so codegen does not wake editors
 * and file watchers every run.
 */
export function writeGeneratedFiles(
  convexDir: string,
  files: GeneratedFile[],
): GeneratedFileStatus[] {
  const generatedDir = join(convexDir, "_generated");
  mkdirSync(generatedDir, { recursive: true });

  return files.map((file) => {
    const target = join(generatedDir, file.fileName);
    const existed = existsSync(target);

    if (existed && readFileSync(target, "utf8") === file.content) {
      return { fileName: file.fileName, status: "unchanged" };
    }

    writeFileSync(target, file.content, "utf8");
    return {
      fileName: file.fileName,
      status: existed ? "updated" : "created",
    };
  });
}

/** 根据上次生成的文件判断 codegen 使用的是静态还是推断模式。 */
export function detectCodegenMode(convexDir: string): {
  staticApi: boolean;
  staticDataModel: boolean;
} {
  const read = (file: string): string => {
    try {
      return readFileSync(join(convexDir, "_generated", file), "utf8");
    } catch {
      return "";
    }
  };
  return {
    staticApi: read("api.d.ts").includes("vultro-codegen: static-api"),
    staticDataModel: read("dataModel.d.ts").includes(
      "vultro-codegen: static-data-model",
    ),
  };
}

/** Wrapper for the CLI entry: prints the result and returns the exit code. */
export async function runCodegen(options: CliOptions): Promise<number> {
  let result: CodegenResult;
  try {
    result = await generate(options);
  } catch (error) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
          null,
          2,
        ),
      );
    } else {
      console.error(
        localize(
          `✗ codegen failed: ${error instanceof Error ? error.message : String(error)}`,
          `✗ codegen 失败：${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
    return 1;
  }

  const changed = result.files.filter((file) => file.status !== "unchanged");
  const created = result.files.filter((file) => file.status === "created").length;
  const updated = result.files.filter((file) => file.status === "updated").length;

  const typecheckFailed =
    options.typecheck === "enable" &&
    result.typecheck !== undefined &&
    !result.typecheck.ok;

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: !typecheckFailed,
          rootDir: result.rootDir,
          files: result.files,
          typecheck: result.typecheck ?? null,
        },
        null,
        2,
      ),
    );
  } else {
    const projectPath = relative(process.cwd(), result.rootDir) || ".";
    console.log(`vultro codegen  ${projectPath}`);

    for (const file of result.files) {
      if (!options.verbose && file.status === "unchanged") continue;
      const label =
        file.status === "created"
          ? "created"
          : file.status === "updated"
            ? "updated"
            : "unchanged";
      console.log(`  ${label.padEnd(9)} convex/_generated/${file.fileName}`);
    }

    if (changed.length === 0) {
      console.log(localize("✓ Generated files are up to date", "✓ 生成文件已是最新"));
    } else {
      console.log(
        localize(
          `✓ Generated ${result.files.length} files (${created} created, ${updated} updated, ${
            result.files.length - created - updated
          } unchanged)`,
          `✓ 生成完成：${result.files.length} 个文件（${created} 新建，${updated} 更新，${
            result.files.length - created - updated
          } 未变）`,
        ),
      );
    }

    if (result.typecheck) {
      printTypecheck(result.typecheck, options.typecheck);
    }
  }

  // With `enable` a type error must fail codegen; `try` only reports it so the
  // user sees the generated output first, matching Concave's default.
  return typecheckFailed ? 1 : 0;
}

/** Prints a typecheck result (codegen and check share this format). */
export function printTypecheck(
  result: TypecheckResult,
  mode: "enable" | "try" | "disable",
): void {
  if (result.skipped) {
    console.log(
      localize(`- Typecheck: ${result.detail}`, `- 类型检查：${result.detail}`),
    );
    return;
  }

  if (result.ok) {
    console.log(
      localize(`✓ Typecheck: ${result.detail}`, `✓ 类型检查：${result.detail}`),
    );
    return;
  }

  const prefix = mode === "enable" ? "✗" : "!";
  const suffix =
    mode === "enable"
      ? ""
      : localize(" (try mode does not block)", "（try 模式不阻断）");
  console.log(
    localize(`${prefix} Typecheck failed${suffix}`, `${prefix} 类型检查失败${suffix}`),
  );
  for (const line of result.diagnostics.slice(0, 12)) {
    console.log(`  ${line}`);
  }
  if (result.diagnostics.length > 12) {
    console.log(
      localize(
        `  ... ${result.diagnostics.length - 12} more lines; run the project typecheck directly (tsc / bun check)`,
        `  ... 还有 ${result.diagnostics.length - 12} 行，请直接运行项目类型检查（tsc / bun check）`,
      ),
    );
  }
}

/** 读取 CLI 版本号（package.json）。 */
function readCliVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** 简单帮助文本（详细子命令帮助后续再补）。 */
function helpText(): string {
  return localize(
    [
      "vultro <command> [options]",
      "",
      "Commands:",
      "  create <directory> [--runtime node|bun|cloudflare] [--workspace] 创建新项目",
      "  init [directory] [--runtime node|bun|cloudflare] [--workspace] 为已有项目接入 Nitro 模块或独立后端",
      "  dev [directory] [--bun|--node|--cloudflare] [--port 3100] [--host 127.0.0.1]   独立 Convex 开发服务（不改动前端配置）",
      "  build [directory] [--runtime bun|node|cloudflare] [--out-dir .vultro/build] 构建可独立运行的后端 target JS",
      "  start [directory] [--runtime bun|node] [--port 3100] 启动 build 产物",
      "  rules [directory] [--json] 生成或刷新 AGENTS.md 和 Vultro 技能",
      "  codegen [directory] [--typecheck enable|try|disable] 生成 convex/_generated",
      "  mcp [--writes] [--allow-internal] [--allow <patterns>] 启动 MCP stdio server",
      "  version",
      "  help",
    ].join("\n"),
    [
      "vultro <命令> [选项]",
      "",
      "可用命令：",
      "  create <目录> [--runtime node|bun|cloudflare] [--workspace] 创建新项目",
      "  init [目录] [--runtime node|bun|cloudflare] [--workspace] 为已有项目接入 Nitro 模块或独立后端",
      "  dev [目录] [--bun|--node|--cloudflare] [--port 3100] [--host 127.0.0.1]   独立 Convex 开发服务（不改动前端配置）",
      "  build [目录] [--runtime bun|node|cloudflare] [--out-dir .vultro/build] 构建可独立运行的后端 target JS",
      "  start [目录] [--runtime bun|node] [--port 3100] 启动 build 产物",
      "  rules [目录] [--json] 生成或刷新 AGENTS.md 和 Vultro 技能",
      "  codegen [目录] [--typecheck enable|try|disable] 生成 convex/_generated",
      "  mcp [--writes] [--allow-internal] [--allow <模式>] 启动 MCP stdio server",
      "  version",
      "  help",
    ].join("\n"),
  );
}

/** CLI 主入口：解析参数并分发命令。 */
export async function main(argv: string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`✗ ${error.message}`);
      return 2;
    }
    throw error;
  }

  if (options.command === "version") {
    console.log(`@vultro/cli ${readCliVersion()}`);
    return 0;
  }
  if (options.command === "help") {
    console.log(helpText());
    return 0;
  }
  if (options.command === "create") return runCreateCommand(options);
  if (options.command === "init") return runInitCommand(options);
  if (options.command === "rules") return runRulesCommand(options);
  if (options.command === "codegen") return runCodegen(options);
  if (options.command === "mcp") {
    return runMcp(mcpOptionsFromCli(options), readCliVersion());
  }
  if (options.command === "build") {
    return runBuild(options);
  }
  if (options.command === "start") {
    return runStartCommand(options);
  }
  if (options.command === "dev") {
    try {
      return await runDev(options);
    } catch (error) {
      console.error(
        localize(
          `✗ dev failed: ${error instanceof Error ? error.message : String(error)}`,
          `✗ dev 失败：${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return 1;
    }
  }

  // 所有 Command 分支都已在上方 return；这里用于让 TypeScript 检查命令穷尽性。
  const unreachable: never = options.command;
  throw new Error(`Unhandled command: ${String(unreachable)}`);
}

if (import.meta.main) {
  const exitCode = await main(process.argv.slice(2));
  // 不强制 process.exit：大 JSON 输出写到管道时可能被截断。
  process.exitCode = exitCode;
}
