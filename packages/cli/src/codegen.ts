import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { CliOptions } from "./args.ts";
import { localize } from "./i18n.ts";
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
 * `vultro codegen` 的实现。
 *
 * 流程：
 * 1. 找到项目与 schema；
 * 2. 加载 `convex/` 下的模块，读取函数元数据；
 * 3. 生成 `_generated/` 下的五个文件；
 * 4. 按 `--typecheck` 策略决定是否运行类型检查。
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

/** 执行 codegen，返回可供 check / 测试复用的结构化结果。 */
export async function generate(
  options: CliOptions,
  runtime: { refreshModules?: boolean } = {},
): Promise<CodegenResult> {
  // 记录 bootstrap 前 server.js 是否存在：如果不存在，它其实是本次
  // 新建的文件，输出时应该标成 created 而不是 unchanged。
  const rootDir = findProjectDir(options.dir);
  const serverExisted = existsSync(join(rootDir, "convex", "_generated", "server.js"));

  const project = await loadProject({
    dir: rootDir,
    // 首次 codegen 时 `_generated/server.js` 可能还不存在；先补一个最小
    // 文件，用户模块才能被 import。
    bootstrapGeneratedServer: true,
    // 常驻进程（Vite 插件）必须清缓存才能读到最新源码；单次 CLI 执行
    // 保持默认开启，行为一致。
    refreshModules: runtime.refreshModules,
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

  // 组件 manifest 是构建期产物：写到 convex 项目根目录的隐藏目录
  // `node_modules/.vultro/`，不进 `_generated/`（与 Convex 官方的生成文件
  // 清单保持一致）。Vite 入口 / 自定义入口从这里读取。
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
 * 把生成内容写入 `convex/_generated/`。
 *
 * 只有内容变化时才写文件，避免每次 codegen 都触发编辑器和文件监听器。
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

/** CLI 入口调用的包装：负责打印结果并返回退出码。 */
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

  // `enable` 模式下类型错误必须让 codegen 失败；`try` 只提示，方便
  // 用户先看到生成结果，符合 Concave 的默认行为。
  return typecheckFailed ? 1 : 0;
}

/** 打印类型检查结果（codegen 与 check 共用同一套格式）。 */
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
