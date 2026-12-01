import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  readSchema,
  type AnyValidator,
  type SchemaInfo,
} from "@vultro/core";

/**
 * 项目发现与模块加载。
 *
 * CLI 需要复用真实的用户代码（而不是解析 AST）：
 * - schema 通过 `defineSchema()` 运行后可以直接读取表 / 索引 / 校验器；
 * - 函数通过 `query()` / `mutation()` 运行后带有 `_type` / `_visibility`
 *   元数据，codegen 不需要猜测导出类型。
 *
 * 代价是模块加载会执行用户顶层代码。Convex 的官方 codegen 也是运行
 * 模块来读取函数元数据的，因此这里保持一致；如果模块顶层有副作用，
 * 应该放到 handler 内部。
 */

/** 支持的源码扩展名。 */
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

/** 用户函数元数据。 */
export interface FunctionExport {
  /** 导出名，例如 `send`。 */
  name: string;
  kind: "query" | "mutation" | "action" | "httpAction";
  visibility: "public" | "internal";
  argsValidator?: AnyValidator;
  returnsValidator?: AnyValidator;
}

/** 一个 `convex/` 模块。 */
export interface ConvexModule {
  /** 相对 `convex/` 的路径（无扩展名，使用 `/`），例如 `admin/users`。 */
  name: string;
  /** 相对项目根目录的路径，用于错误提示。 */
  relativePath: string;
  /** 绝对路径。 */
  filePath: string;
  functions: FunctionExport[];
}

/** 原始 schema 的宽松形状；只用来读取 check 需要的元数据。 */
export interface RawSchemaLike {
  tables?: Record<string, RawTableLike>;
}

interface RawTableLike {
  validator?: AnyValidator;
  export?: () => {
    indexes?: Array<{ indexDescriptor: string; fields: string[] }>;
    searchIndexes?: unknown[];
    vectorIndexes?: unknown[];
  };
}

/** 加载后的项目。 */
export interface ConvexProject {
  /** 包含 `convex/` 的项目根目录（绝对路径）。 */
  rootDir: string;
  /** `convex/` 目录（绝对路径）。 */
  convexDir: string;
  /** `convex/schema.ts`（如果存在）。 */
  schemaPath?: string;
  /** schema 模块使用 default 导出还是具名 `schema` 导出。 */
  schemaExportName?: "default" | "schema";
  /** 原始 schema 定义。 */
  rawSchema?: RawSchemaLike;
  /** 归一化后的 schema。 */
  schema: SchemaInfo;
  /** 所有包含函数的模块，按路径排序。 */
  modules: ConvexModule[];
  /** 所有源码文件（包含没有函数的 helper / schema），用于静态扫描。 */
  sourceFiles: string[];
  /** 加载失败的模块；check 会逐条报告，codegen 则直接拒绝生成。 */
  moduleErrors: ModuleLoadError[];
}

/** 单个模块的加载错误。 */
export interface ModuleLoadError {
  /** 相对项目根目录的路径。 */
  relativePath: string;
  message: string;
}

export class ProjectError extends Error {}

export interface LoadProjectOptions {
  /** 起始目录；默认当前工作目录。 */
  dir?: string;
  /**
   * codegen 在首次运行时需要先生成 `_generated/server.js`，否则用户模块
   * 顶部的 `import { query } from "./_generated/server"` 会加载失败。
   * check 不会自动写文件，因此传 false。
   */
  bootstrapGeneratedServer?: boolean;
}

/**
 * 从任意目录向上寻找包含 `convex/` 的项目根目录。
 *
 * 允许在项目子目录里执行 `vultro codegen`，行为与 `concave` / `convex`
 * 的“从当前目录开始向上找”一致。
 */
export function findProjectDir(start = process.cwd()): string {
  let current = resolve(start);

  // 如果用户直接传了 `convex/` 目录，则项目根目录是它的父目录。
  if (current.split(sep).pop() === "convex" && isDirectory(current)) {
    return dirname(current);
  }

  while (true) {
    if (isDirectory(join(current, "convex"))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  throw new ProjectError(
    `没有找到 convex/ 目录（从 ${resolve(start)} 开始向上查找）。请先创建 Convex 项目结构。`,
  );
}

/** 递归列出 `convex/` 下的源码文件。 */
export function discoverSourceFiles(convexDir: string): string[] {
  const files: string[] = [];

  const walk = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "_generated" || entry.name === "node_modules") continue;
      if (entry.name.startsWith(".")) continue;

      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const extension = extname(entry.name);
      if (!SOURCE_EXTENSIONS.has(extension)) continue;
      if (entry.name.endsWith(".d.ts")) continue;
      // 测试文件不是 Convex 模块，加载它们会引入 bun:test 等副作用。
      if (/\.(test|spec)\.[^.]+$/.test(entry.name)) continue;

      files.push(fullPath);
    }
  };

  walk(convexDir);
  return files.sort((left, right) => left.localeCompare(right));
}

/**
 * 加载项目 schema 与函数模块。
 *
 * 任一模块加载失败都会抛出 `ProjectError`，并在消息中带上相对路径，
 * 避免用户只看到一个裸的 `Cannot find module`。
 */
export async function loadProject(
  options: LoadProjectOptions = {},
): Promise<ConvexProject> {
  const rootDir = findProjectDir(options.dir);
  const convexDir = join(rootDir, "convex");
  const sourceFiles = discoverSourceFiles(convexDir);

  if (options.bootstrapGeneratedServer) {
    await ensureGeneratedServer(convexDir);
  }

  const schemaPath = findSchemaFile(sourceFiles);
  let schemaExportName: "default" | "schema" | undefined;
  let rawSchema: RawSchemaLike | undefined;
  let schema: SchemaInfo = readSchema(undefined);

  if (schemaPath) {
    const loaded = await importModule(schemaPath, rootDir);
    const candidate = pickSchemaExport(loaded, schemaPath, rootDir);
    schemaExportName =
      loaded.default !== undefined ? "default" : "schema";
    if (candidate !== undefined) {
      rawSchema = candidate as RawSchemaLike;
      schema = readSchema(candidate as Parameters<typeof readSchema>[0]);
    }
  }

  const modules: ConvexModule[] = [];
  const moduleErrors: ModuleLoadError[] = [];

  for (const filePath of sourceFiles) {
    if (filePath === schemaPath) continue;

    let loaded: Record<string, unknown>;
    try {
      loaded = await importModule(filePath, rootDir);
    } catch (error) {
      // 单个模块失败不应该阻断整个 check；记录后继续加载其它模块，
      // 让用户一次看到所有问题。codegen 会在此基础上拒绝生成。
      moduleErrors.push({
        relativePath: relative(rootDir, filePath).split(sep).join("/"),
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const functions = collectFunctions(loaded);
    if (functions.length === 0) continue;

    modules.push({
      name: moduleName(convexDir, filePath),
      relativePath: relative(rootDir, filePath).split(sep).join("/"),
      filePath,
      functions,
    });
  }

  modules.sort((left, right) => left.name.localeCompare(right.name));

  return {
    rootDir,
    convexDir,
    schemaPath,
    schemaExportName,
    rawSchema,
    schema,
    modules,
    sourceFiles,
    moduleErrors,
  };
}

/**
 * 检查 `foo.ts` 与 `foo/bar.ts` 这种文件 / 目录同名冲突。
 *
 * Convex 的 API 树用模块路径作为命名空间；一个路径不能同时是函数模块
 * 和目录。提前报告比让 codegen 生成出错误类型更友好。
 */
export function findModulePathConflicts(modules: ConvexModule[]): string[] {
  const names = new Set(modules.map((module) => module.name));
  const conflicts: string[] = [];

  for (const module of modules) {
    const segments = module.name.split("/");
    for (let index = 1; index < segments.length; index++) {
      const prefix = segments.slice(0, index).join("/");
      if (names.has(prefix)) {
        conflicts.push(
          `${module.relativePath} 与 ${prefix} 冲突：同一路径不能既是模块又是目录`,
        );
      }
    }
  }

  return conflicts;
}

/** 判断路径是否是目录。 */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 在源码列表中寻找 schema 文件。 */
function findSchemaFile(sourceFiles: string[]): string | undefined {
  return sourceFiles.find((file) => /(^|\/)schema\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file));
}

/** 动态 import 一个源码文件，并把加载错误包装成可读信息。 */
async function importModule(filePath: string, rootDir: string): Promise<Record<string, unknown>> {
  const displayPath = relative(rootDir, filePath).split(sep).join("/");
  try {
    // 使用 file URL 可以正确处理空格、中文路径和 Windows 盘符。
    return (await import(pathToFileURL(filePath).href)) as Record<string, unknown>;
  } catch (error) {
    throw new ProjectError(
      `加载模块 ${displayPath} 失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** 从 schema 模块中取默认导出（也兼容具名 `schema`）。 */
function pickSchemaExport(
  loaded: Record<string, unknown>,
  schemaPath: string,
  rootDir: string,
): unknown {
  if (loaded.default !== undefined) return loaded.default;
  if (loaded.schema !== undefined) return loaded.schema;
  throw new ProjectError(
    `${relative(rootDir, schemaPath).split(sep).join("/")} 必须默认导出 defineSchema(...) 的结果。`,
  );
}

/** 收集模块中所有 Vultro 函数导出。 */
export function collectFunctions(loaded: Record<string, unknown>): FunctionExport[] {
  const functions: FunctionExport[] = [];

  for (const [name, value] of Object.entries(loaded)) {
    const meta = readFunctionMeta(value);
    if (meta) functions.push({ name, ...meta });
  }

  return functions;
}

/** 读取函数对象上的运行时元数据。 */
function readFunctionMeta(
  value: unknown,
): Omit<FunctionExport, "name"> | undefined {
  if (typeof value !== "function" && (typeof value !== "object" || value === null)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const kind =
    record._type ??
    (record.isQuery
      ? "query"
      : record.isMutation
        ? "mutation"
        : record.isAction
          ? "action"
          : record.isHttpAction
            ? "httpAction"
            : undefined);

  if (
    kind !== "query" &&
    kind !== "mutation" &&
    kind !== "action" &&
    kind !== "httpAction"
  ) {
    return undefined;
  }

  const visibility =
    record._visibility ??
    (record.isInternal ? "internal" : record.isPublic ? "public" : undefined);

  if (visibility !== "public" && visibility !== "internal") return undefined;

  // handler 是函数对象的核心；缺少它的对象不是合法函数定义。
  if (typeof record.handler !== "function") return undefined;

  return {
    kind,
    visibility,
    argsValidator: record.argsValidator as AnyValidator | undefined,
    returnsValidator: record.returnsValidator as AnyValidator | undefined,
  };
}

/** 把绝对路径转换成 `admin/users` 这样的模块名。 */
function moduleName(convexDir: string, filePath: string): string {
  const relativePath = relative(convexDir, filePath);
  const withoutExtension = relativePath.slice(0, -extname(relativePath).length);
  return withoutExtension.split(sep).join("/");
}

/**
 * 首次 codegen 时，用户模块可能还不存在 `_generated/server.js`。
 *
 * 这里先写一个最小的 server.js（与最终生成内容一致），让 `import` 能成功；
 * `server.d.ts` / `api.d.ts` / `dataModel.d.ts` 仍由 codegen 后续正常生成，
 * 避免在类型层面提前写出一份不完整的声明。
 */
async function ensureGeneratedServer(convexDir: string): Promise<void> {
  const generatedDir = join(convexDir, "_generated");
  const serverJs = join(generatedDir, "server.js");
  if (existsSync(serverJs)) return;

  const { renderServerJs } = await import("./codegen-content.ts");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(generatedDir, { recursive: true });
  writeFileSync(serverJs, renderServerJs(), "utf8");
}

/** 读取文本文件；check 的静态扫描使用。 */
export function readSource(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}
