import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { CliOptions } from "./args.ts";
import { localize } from "./i18n.ts";
import { documentFieldPaths, renderGeneratedFiles } from "./codegen-content.ts";
import { writeGeneratedFiles } from "./codegen.ts";
import {
  findModulePathConflicts,
  loadProject,
  readSource,
  type ConvexProject,
} from "./project.ts";
import { runTypecheck } from "./typecheck.ts";

/**
 * `vultro check` 的实现。
 *
 * 参考 `@concavejs/cli` 的检查项，当前覆盖：
 * - 项目结构（convex/、schema、函数模块）；
 * - schema 表 / 索引 / 保留字段；
 * - 生成文件是否最新（`--fix` 可安全重生成）；
 * - 明显的兼容性 / 安全告警（@concavejs 依赖、未实现的 ctx API 等）；
 * - TypeScript 类型检查。
 *
 * 输出刻意保持稳定，方便 CI 与 agent 解析 `--json`。
 */

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface CheckItem {
  id: string;
  status: CheckStatus;
  detail: string;
  diagnostics?: string[];
  /** 该问题能否通过 `--fix` 自动修复。 */
  fixable?: boolean;
}

export interface CheckReport {
  contractVersion: 1;
  ok: boolean;
  rootDir: string;
  checks: CheckItem[];
  summary: {
    checks: number;
    errors: number;
    warnings: number;
  };
}

/** 根据现有生成文件判断上次 codegen 使用的模式。 */
export function detectCodegenMode(convexDir: string): {
  staticApi: boolean;
  staticDataModel: boolean;
} {
  const api = readIfExists(join(convexDir, "_generated", "api.d.ts"));
  const dataModel = readIfExists(join(convexDir, "_generated", "dataModel.d.ts"));

  return {
    staticApi: api.includes("vultro-codegen: static-api"),
    staticDataModel: dataModel.includes("vultro-codegen: static-data-model"),
  };
}

/** 英文数量短语：1 module / 2 modules。 */
function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** 执行 check，返回结构化报告。 */
export async function collectCheckReport(options: CliOptions): Promise<CheckReport> {
  const checks: CheckItem[] = [];

  let project: ConvexProject | undefined;
  try {
    project = await loadProject({
      dir: options.dir,
      // check 默认只读；只有 --fix 才允许补写缺失的生成文件。
      bootstrapGeneratedServer: options.fix,
    });
  } catch (error) {
    checks.push({
      id: "project",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
    });
    return finishReport(options, process.cwd(), checks);
  }

  const projectPath = relative(process.cwd(), project.rootDir) || ".";
  checks.push({
    id: "project",
    status: "ok",
    detail: localize(
      `Found ${projectPath} with ${plural(project.modules.length, "function module")}`,
      `找到 ${projectPath}，${project.modules.length} 个函数模块`,
    ),
  });

  if (project.moduleErrors.length > 0) {
    checks.push({
      id: "modules",
      status: "fail",
      detail: localize(
        `${plural(project.moduleErrors.length, "module")} failed to load`,
        `${project.moduleErrors.length} 个模块加载失败`,
      ),
      diagnostics: project.moduleErrors.map(
        (error) => `${error.relativePath}: ${error.message}`,
      ),
    });
  } else {
    const functionCount = project.modules.reduce(
      (total, module) => total + module.functions.length,
      0,
    );
    const conflicts = findModulePathConflicts(project.modules);

    checks.push({
      id: "modules",
      status:
        conflicts.length > 0 ? "fail" : project.modules.length === 0 ? "warn" : "ok",
      detail:
        conflicts.length > 0
          ? localize(
              plural(conflicts.length, "module path conflict"),
              `${conflicts.length} 个模块路径冲突`,
            )
          : project.modules.length === 0
            ? localize("No function modules found", "没有发现任何函数模块")
            : localize(
                `${plural(project.modules.length, "module")}, ${plural(functionCount, "function")}`,
                `${project.modules.length} 个模块，${functionCount} 个函数`,
              ),
      diagnostics: conflicts.length > 0 ? conflicts : undefined,
    });
  }

  checks.push(validateSchema(project));
  checks.push(
    project.moduleErrors.length > 0
      ? {
          id: "codegen",
          status: "skip",
          detail: localize(
            "Module loading failed; cannot compare generated files",
            "模块加载失败，无法比较生成文件是否最新",
          ),
        }
      : validateCodegen(project, options),
  );
  checks.push(collectAdvisories(project));

  if (options.typecheck === "disable") {
    checks.push({
      id: "typecheck",
      status: "skip",
      detail: localize("Skipped by --no-typecheck", "已通过 --no-typecheck 跳过"),
    });
  } else {
    const typecheck = runTypecheck(project.rootDir);
    checks.push({
      id: "typecheck",
      status: typecheck.ok ? (typecheck.skipped ? "skip" : "ok") : "fail",
      detail: typecheck.detail,
      diagnostics: typecheck.diagnostics.length > 0 ? typecheck.diagnostics : undefined,
    });
  }

  return finishReport(options, project.rootDir, checks);
}

/** 校验 schema 的表、索引与保留字段。 */
function validateSchema(project: ConvexProject): CheckItem {
  if (!project.schemaPath) {
    return {
      id: "schema",
      status: "fail",
      detail: localize("Missing convex/schema.ts", "缺少 convex/schema.ts"),
    };
  }

  if (project.schema.tables.size === 0) {
    return {
      id: "schema",
      status: "fail",
      detail: localize("schema does not define any tables", "schema 没有定义任何表"),
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  let indexCount = 0;

  for (const [tableName, table] of project.schema.tables) {
    if (tableName.startsWith("_")) {
      errors.push(
        localize(
          `Table name "${tableName}" cannot start with _ (reserved for system tables)`,
          `表名 "${tableName}" 不能以 _ 开头（系统表保留前缀）`,
        ),
      );
    }

    const fields = documentFieldPaths(table.validator);
    for (const index of table.indexes.values()) {
      indexCount++;
      if (index.name.startsWith("_") && !index.virtual) {
        warnings.push(
          localize(
            `Index "${index.name}" on table "${tableName}" uses the reserved _ prefix`,
            `表 "${tableName}" 的索引 "${index.name}" 使用了保留前缀 _`,
          ),
        );
      }
      for (const field of index.fields) {
        if (!fields.has(field)) {
          errors.push(
            localize(
              `Index "${index.name}" on table "${tableName}" references missing field "${field}"`,
              `表 "${tableName}" 的索引 "${index.name}" 引用了不存在的字段 "${field}"`,
            ),
          );
        }
      }
    }

    const rawTable = project.rawSchema?.tables?.[tableName];
    const exported = rawTable?.export?.();
    // 搜索索引已由 Runtime 的 withSearchIndex / search 维护；这里校验
    // searchField 与 filterFields 是否真实存在。向量索引仍未实现。
    const searchIndexes = [
      ...(exported?.searchIndexes ?? []),
      ...(exported?.stagedSearchIndexes ?? []),
    ] as Array<{
      indexDescriptor: string;
      searchField: string;
      filterFields?: string[];
    }>;
    for (const index of searchIndexes) {
      indexCount++;
      if (!fields.has(index.searchField)) {
        errors.push(
          localize(
            `Search index "${index.indexDescriptor}" on table "${tableName}" references missing field "${index.searchField}"`,
            `表 "${tableName}" 的搜索索引 "${index.indexDescriptor}" 引用了不存在的字段 "${index.searchField}"`,
          ),
        );
      }
      for (const field of index.filterFields ?? []) {
        if (!fields.has(field)) {
          errors.push(
            localize(
              `Search index "${index.indexDescriptor}" on table "${tableName}" references missing filter field "${field}"`,
              `表 "${tableName}" 的搜索索引 "${index.indexDescriptor}" 过滤字段 "${field}" 不存在`,
            ),
          );
        }
      }
    }
    const vectorIndexes = [
      ...(exported?.vectorIndexes ?? []),
      ...(exported?.stagedVectorIndexes ?? []),
    ] as Array<{
      indexDescriptor: string;
      vectorField: string;
      dimensions?: number;
      filterFields?: string[];
    }>;
    for (const index of vectorIndexes) {
      indexCount++;
      if (!fields.has(index.vectorField)) {
        errors.push(
          localize(
            `Vector index "${index.indexDescriptor}" on table "${tableName}" references missing field "${index.vectorField}"`,
            `表 "${tableName}" 的向量索引 "${index.indexDescriptor}" 引用了不存在的字段 "${index.vectorField}"`,
          ),
        );
      }
      if (!Number.isInteger(index.dimensions) || Number(index.dimensions) <= 0) {
        errors.push(
          localize(
            `Vector index "${index.indexDescriptor}" on table "${tableName}" must declare positive integer dimensions`,
            `表 "${tableName}" 的向量索引 "${index.indexDescriptor}" 必须声明正整数 dimensions`,
          ),
        );
      }
      for (const field of index.filterFields ?? []) {
        if (!fields.has(field)) {
          errors.push(
            localize(
              `Vector index "${index.indexDescriptor}" on table "${tableName}" references missing filter field "${field}"`,
              `表 "${tableName}" 的向量索引 "${index.indexDescriptor}" 过滤字段 "${field}" 不存在`,
            ),
          );
        }
      }
    }
  }

  if (errors.length > 0) {
    return {
      id: "schema",
      status: "fail",
      detail: localize(
        `${plural(project.schema.tables.size, "table")}, but ${plural(errors.length, "problem")} ${errors.length === 1 ? "was" : "were"} found`,
        `${project.schema.tables.size} 张表，但存在 ${errors.length} 个问题`,
      ),
      diagnostics: [...errors, ...warnings],
    };
  }

  return {
    id: "schema",
    status: warnings.length > 0 ? "warn" : "ok",
    detail: localize(
      `${plural(project.schema.tables.size, "table")}, ${plural(indexCount, "index", "indexes")}`,
      `${project.schema.tables.size} 张表，${indexCount} 个索引`,
    ),
    diagnostics: warnings.length > 0 ? warnings : undefined,
  };
}

/** 比较磁盘上的生成文件与当前 schema / 模块是否一致。 */
function validateCodegen(project: ConvexProject, options: CliOptions): CheckItem {
  if (!project.schemaPath) {
    return {
      id: "codegen",
      status: "skip",
      detail: localize(
        "Missing schema; cannot generate dataModel.d.ts",
        "缺少 schema，无法生成 dataModel.d.ts",
      ),
    };
  }

  const detected = detectCodegenMode(project.convexDir);
  const staticApi = options.staticApi || detected.staticApi;
  const staticDataModel = options.staticDataModel || detected.staticDataModel;

  let expected;
  try {
    expected = renderGeneratedFiles(project, { staticApi, staticDataModel });
  } catch (error) {
    return {
      id: "codegen",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const generatedDir = join(project.convexDir, "_generated");
  const stale: string[] = [];

  for (const file of expected) {
    const target = join(generatedDir, file.fileName);
    if (!existsSync(target)) {
      stale.push(localize(`${file.fileName}: missing`, `${file.fileName}: 缺失`));
      continue;
    }
    if (readFileSync(target, "utf8") !== file.content) {
      stale.push(
        localize(
          `${file.fileName}: content is out of date with schema / modules`,
          `${file.fileName}: 内容与当前 schema / 模块不一致`,
        ),
      );
    }
  }

  if (stale.length === 0) {
    return {
      id: "codegen",
      status: "ok",
      detail: localize(
        `${plural(expected.length, "generated file")} ${expected.length === 1 ? "is" : "are"} up to date`,
        `${expected.length} 个生成文件均为最新`,
      ),
    };
  }

  if (options.fix) {
    writeGeneratedFiles(project.convexDir, expected);
    return {
      id: "codegen",
      status: "ok",
      detail: localize(
        `Regenerated ${plural(stale.length, "file")}`,
        `已重新生成 ${stale.length} 个文件`,
      ),
      fixable: true,
    };
  }

  return {
    id: "codegen",
    status: "fail",
    detail: localize(
      `${plural(stale.length, "generated file")} ${stale.length === 1 ? "is" : "are"} stale`,
      `${stale.length} 个生成文件已过期`,
    ),
    diagnostics: [
      ...stale,
      localize(
        "Run vultro codegen or vultro check --fix",
        "运行 vultro codegen 或 vultro check --fix",
      ),
    ],
    fixable: true,
  };
}

/** 收集兼容性 / 安全方面的告警。 */
function collectAdvisories(project: ConvexProject): CheckItem {
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const filePath of project.sourceFiles) {
    const source = readSource(filePath);
    const displayPath = relative(project.rootDir, filePath).split("\\").join("/");

    // 项目硬性约束：运行时、测试包和示例应用都不能 import @concavejs/*。
    // 只匹配真正的 import / require，避免注释或普通字符串造成误报。
    if (/(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']@concavejs\//.test(source)) {
      errors.push(
        localize(
          `${displayPath} imports @concavejs/* (forbidden in this project)`,
          `${displayPath} 导入了 @concavejs/*（本项目禁止该依赖）`,
        ),
      );
    }

    if (/\bhttpAction\s*\(/.test(source)) {
      warnings.push(
        localize(
          `${displayPath} uses httpAction; Vultro supports convex/http.ts routes (via /_http<path> under a single Worker)`,
          `${displayPath} 使用了 httpAction；Vultro 已支持 convex/http.ts 路由（单 Worker 下通过 /_http<path> 访问）`,
        ),
      );
    }

    if (/\bctx\.scheduler\b/.test(source)) {
      warnings.push(
        localize(
          `${displayPath} uses ctx.scheduler; Vultro implements runAfter / runAt / cancel, and crons.ts jobs run on the DO alarm`,
          `${displayPath} 使用了 ctx.scheduler；Vultro 已实现 runAfter / runAt / cancel，crons.ts 的周期任务由 DO alarm 执行`,
        ),
      );
    }

    if (/\bctx\.storage\b/.test(source)) {
      warnings.push(
        localize(
          `${displayPath} uses ctx.storage; Vultro implements file storage with a 25MB per-file limit stored in Durable Object SQLite`,
          `${displayPath} 使用了 ctx.storage；Vultro 已实现文件存储，单文件上限 25MB，内容保存在 Durable Object SQLite`,
        ),
      );
    }
  }

  const packageJsonPath = join(project.rootDir, "package.json");
  if (existsSync(packageJsonPath)) {
    try {
      const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const dependencies = {
        ...packageJson.dependencies,
        ...packageJson.devDependencies,
      };
      if (!dependencies.convex) {
        warnings.push(
          localize(
            "package.json does not declare the convex dependency; user functions usually import convex/values",
            "package.json 没有声明 convex 依赖；用户函数通常需要 convex/values",
          ),
        );
      }

      const forbiddenDependencies = Object.keys(dependencies).filter((name) =>
        name.startsWith("@concavejs/"),
      );
      if (forbiddenDependencies.length > 0) {
        errors.push(
          localize(
            `package.json declares forbidden dependencies: ${forbiddenDependencies.join(", ")}`,
            `package.json 声明了禁止的依赖：${forbiddenDependencies.join(", ")}`,
          ),
        );
      }
    } catch {
      warnings.push(
        localize("package.json is not valid JSON", "package.json 不是合法的 JSON"),
      );
    }
  }

  if (errors.length > 0) {
    return {
      id: "advisories",
      status: "fail",
      detail: localize(
        `${plural(errors.length, "error")}, ${plural(warnings.length, "warning")}`,
        `${errors.length} 个错误，${warnings.length} 个警告`,
      ),
      diagnostics: [...errors, ...warnings],
    };
  }

  if (warnings.length > 0) {
    return {
      id: "advisories",
      status: "warn",
      detail: localize(
        `${warnings.length} compatibility warnings`,
        `${warnings.length} 个兼容性警告`,
      ),
      diagnostics: warnings,
    };
  }

  return {
    id: "advisories",
    status: "ok",
    detail: localize("No compatibility warnings found", "未发现兼容性警告"),
  };
}

/** 汇总报告；`--strict` 会把警告也视为失败。 */
function finishReport(
  options: CliOptions,
  rootDir: string,
  checks: CheckItem[],
): CheckReport {
  const errors = checks.filter((check) => check.status === "fail").length;
  const warnings = checks.filter((check) => check.status === "warn").length;

  return {
    contractVersion: 1,
    ok: errors === 0 && (!options.strict || warnings === 0),
    rootDir,
    checks,
    summary: {
      checks: checks.length,
      errors,
      warnings,
    },
  };
}

/** CLI 入口：打印人类可读报告或 `--json`，返回退出码。 */
export async function runCheck(options: CliOptions): Promise<number> {
  let report: CheckReport;
  try {
    report = await collectCheckReport(options);
  } catch (error) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            contractVersion: 1,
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
          `✗ check failed: ${error instanceof Error ? error.message : String(error)}`,
          `✗ check 失败：${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
    return 1;
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report, options);
  }

  return report.ok ? 0 : 1;
}

/** 人类可读输出。 */
export function printReport(report: CheckReport, options: CliOptions): void {
  const projectPath = relative(process.cwd(), report.rootDir) || ".";
  console.log(`vultro check  ${projectPath}`);
  console.log("");

  const symbols: Record<CheckStatus, string> = {
    ok: "✓",
    warn: "!",
    fail: "✗",
    skip: "-",
  };

  for (const check of report.checks) {
    console.log(`${symbols[check.status]} ${check.id.padEnd(11)} ${check.detail}`);
    for (const line of check.diagnostics ?? []) {
      console.log(`  ${line}`);
    }
  }

  console.log("");

  if (report.ok) {
    console.log(
      report.summary.warnings > 0
        ? localize(
            `✓ check passed (${report.summary.warnings} ${
              report.summary.warnings === 1 ? "warning" : "warnings"
            })`,
            `✓ 检查通过（${report.summary.warnings} 个警告）`,
          )
        : localize("✓ check passed", "✓ 检查通过"),
    );
    return;
  }

  const fixable = report.checks.some((check) => check.fixable);
  console.log(
    localize(
      `✗ check failed: ${report.summary.errors} ${
        report.summary.errors === 1 ? "error" : "errors"
      }, ${report.summary.warnings} ${
        report.summary.warnings === 1 ? "warning" : "warnings"
      }`,
      `✗ 检查失败：${report.summary.errors} 个错误，${report.summary.warnings} 个警告`,
    ),
  );
  if (options.strict && report.summary.errors === 0) {
    console.log(
      localize(
        "  --strict mode treats warnings as errors",
        "  --strict 模式把警告视为错误",
      ),
    );
  }
  if (fixable) {
    console.log(
      localize(
        "  Run vultro check --fix to regenerate stale files",
        "  运行 vultro check --fix 可修复生成文件",
      ),
    );
  }
}

/** 读取文件；不存在时返回空字符串。 */
function readIfExists(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
