import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { localize } from "./i18n.ts";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { readSchema, type AnyValidator, type SchemaInfo } from "@vultro/core";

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
    stagedDbIndexes?: Array<{ indexDescriptor: string; fields: string[] }>;
    searchIndexes?: unknown[];
    stagedSearchIndexes?: unknown[];
    vectorIndexes?: unknown[];
    stagedVectorIndexes?: unknown[];
  };
}

/** 加载后的项目。 */
/** 通过 `convex/convex.config.ts` 发现的一个组件。 */
export interface ProjectComponent {
  /** 当前层级内的挂载名（`app.use(component, { name })` 或默认名）。 */
  name: string;
  /** 完整组件路径，例如 `counter` 或 `counter.notes`。 */
  path: string;
  /** defineComponent("...") 中的默认名称。 */
  defaultName: string;
  /** 组件自身的 `convex.config.ts`。 */
  configPath: string;
  /** 组件包根目录（包含 convex/ 的目录）。 */
  rootDir: string;
  /** 组件的 convex/ 目录。 */
  convexDir: string;
  schemaPath?: string;
  schemaExportName?: "default" | "schema";
  /** 组件的函数模块（不含 schema / _generated）。 */
  modules: Array<{
    name: string;
    filePath: string;
    /** 函数导出元数据，用于生成带类型的组件引用树。 */
    functions: FunctionExport[];
  }>;
  /** 组件继续 mount 的子组件。 */
  children: ProjectComponent[];
}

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
  /** `convex/convex.config.ts` 中 mount 的组件。 */
  components: ProjectComponent[];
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
  /**
   * 导入模块前清空项目源码的模块缓存。
   *
   * 常驻进程（Vite dev server / 测试）会反复调用 codegen；运行时的 `import()`
   * 缓存不会因为文件改动自动失效，不清缓存就会一直读到旧模块。CLI 单次
   * 执行时清缓存几乎没有成本，因此默认开启。
   */
  refreshModules?: boolean;
}

/**
 * 清空 `roots` 目录下（不含 `node_modules`）已加载模块的缓存。
 *
 * Bun 会把 ESM `import()` 的结果同样登记在 `require.cache` 里，删除条目后
 * 下一次 `import()` 会重新读取磁盘；Node 的 ESM 缓存不暴露且无法失效，
 * 因此这个函数只对 Bun 生效（其它运行时返回 0，由调用方回退到子进程）。
 *
 * 只清理项目自己的源码，避免把 `@vultro/core`、`convex` 等依赖也重新求值，
 * 那会破坏模块单例（例如 `instanceof` 判断、运行时全局状态）。
 */
export function clearModuleCache(roots: string[]): number {
  const cache = createRequire(import.meta.url).cache;
  if (!cache) return 0;

  const prefixes = roots.map((root) => resolve(root) + sep);
  const nodeModules = `${sep}node_modules${sep}`;
  let removed = 0;

  for (const key of Object.keys(cache)) {
    if (key.includes(nodeModules)) continue;
    const file = resolve(key);
    if (!prefixes.some((prefix) => file.startsWith(prefix))) continue;
    delete cache[key];
    removed++;
  }

  return removed;
}

/**
 * 从任意目录向上寻找包含 `convex/` 的项目根目录。
 *
 * 允许在项目子目录里执行 `vultro codegen`，行为与 `convex`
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
    localize(
      `Could not find a convex/ directory (searched upward from ${resolve(start)}). Create a Convex project first.`,
      `没有找到 convex/ 目录（从 ${resolve(start)} 开始向上查找）。请先创建 Convex 项目结构。`,
    ),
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
      // 应用 / 组件的 convex.config.ts 由 CLI 静态解析；直接 import 会触发
      // defineApp().use() 对构建期元数据的依赖。
      if (/^convex\.config\.[^.]+$/.test(entry.name)) continue;
      // `auth.config.ts` 是 Convex 的身份提供方配置，不是函数模块；它不是
      // Vultro 的运行时配置（Vultro 自动校验 deployment 自己签发的 token），
      // 加载它反而会因为缺少 CONVEX_CLOUD_URL 等环境变量失败。
      if (/^auth\.config\.[^.]+$/.test(entry.name)) continue;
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

  // 常驻进程里必须清掉旧模块，否则改完函数后读取的仍是第一次加载的版本。
  // 清整个项目根目录（跳过 node_modules）：用户模块经常 import 项目内的
  // 共享校验器，只清 `convex/` 会让这些依赖保持旧值。
  if (options.refreshModules !== false) {
    clearModuleCache([rootDir]);
  }

  const schemaPath = findSchemaFile(sourceFiles);
  let schemaExportName: "default" | "schema" | undefined;
  let rawSchema: RawSchemaLike | undefined;
  let schema: SchemaInfo = readSchema(undefined);

  if (schemaPath) {
    const loaded = await importModule(schemaPath, rootDir);
    const candidate = pickSchemaExport(loaded, schemaPath, rootDir);
    schemaExportName = loaded.default !== undefined ? "default" : "schema";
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

  const components = await loadComponentRegistrations(convexDir, rootDir);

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
    components,
  };
}

/**
 * 静态解析 `convex/convex.config.ts` 的 `defineApp()` / `app.use(...)`。
 *
 * 不执行配置模块（`defineApp().use()` 依赖 Convex 构建期注入的
 * `componentDefinitionPath`），只解析 import 与 use 声明，然后回到组件
 * 包目录读取它自己的 schema / 函数模块。
 *
 * 解析是递归的：组件配置里的 `.use(...)` 会生成 `parent.child` 子组件。
 * 循环 mount（A 使用 B、B 又使用 A）会被检测并报错，避免生成无限嵌套。
 */
async function loadComponentRegistrations(
  convexDir: string,
  rootDir: string,
): Promise<ProjectComponent[]> {
  const configPath = findConfigPath(convexDir);
  if (!configPath) return [];
  return loadConfigRegistrations(configPath, rootDir, "", []);
}

/** 在目录中寻找 convex.config.*。 */
function findConfigPath(directory: string): string | undefined {
  return [
    "convex.config.ts",
    "convex.config.mts",
    "convex.config.js",
    "convex.config.mjs",
  ]
    .map((name) => join(directory, name))
    .find((candidate) => existsSync(candidate));
}

/** 递归解析一个 config 文件中的 `.use(...)`。 */
async function loadConfigRegistrations(
  configPath: string,
  rootDir: string,
  prefix: string,
  stack: string[],
): Promise<ProjectComponent[]> {
  const absoluteConfig = resolve(configPath);
  if (stack.includes(absoluteConfig)) {
    const chain = [...stack, absoluteConfig]
      .map((path) => relative(rootDir, path).split(sep).join("/"))
      .join(" -> ");
    throw new ProjectError(
      localize(`Circular component mount: ${chain}`, `组件循环 mount：${chain}`),
    );
  }
  const source = readFileSync(configPath, "utf8");

  const imports = new Map<string, string>();
  for (const match of source.matchAll(
    /import\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']/g,
  )) {
    imports.set(match[1]!, match[2]!);
  }

  const registrations: ProjectComponent[] = [];
  const seen = new Set<string>();
  for (const use of findComponentUses(source)) {
    const identifier = use.identifier;
    const spec = imports.get(identifier);
    if (!spec) {
      throw new ProjectError(
        localize(
          `${relative(rootDir, configPath)} uses ${identifier} but has no matching import`,
          `${relative(rootDir, configPath)} 使用了 ${identifier}，但没有找到对应的 import`,
        ),
      );
    }
    const componentConfigPath = resolveComponentSpec(spec, dirname(configPath));
    if (!componentConfigPath) {
      throw new ProjectError(
        localize(
          `Cannot resolve component "${spec}"; check the package name or relative path`,
          `无法解析组件 "${spec}"；请检查包名或相对路径是否正确`,
        ),
      );
    }
    const componentRoot = dirname(componentConfigPath);
    // 本地组件的目录约定是 `<root>/convex/`；npm 包通常把编译产物直接
    // 放在 `dist/component/`（schema.js 与函数模块同级）。后者没有
    // `convex/` 子目录时，把配置所在目录当作模块目录。
    // schema 是可选的：组件可以只有函数、没有表。
    const localConvexDir = join(componentRoot, "convex");
    const componentConvexDir = existsSync(localConvexDir)
      ? localConvexDir
      : spec.startsWith(".")
        ? localConvexDir
        : componentRoot;
    if (!existsSync(componentConvexDir)) {
      throw new ProjectError(
        localize(
          `Component ${spec} is missing its convex/ directory: ${relative(rootDir, componentConvexDir)}`,
          `组件 ${spec} 缺少 convex/ 目录：${relative(rootDir, componentConvexDir)}`,
        ),
      );
    }

    const componentSource = readFileSync(componentConfigPath, "utf8");
    const definedName =
      /defineComponent(?:<[^>]*>)?\(\s*["'`]([^"'`]+)["'`]/.exec(
        componentSource,
      )?.[1] ?? basename(componentRoot);
    const name = topLevelComponentName(use.options) ?? definedName;
    if (name.includes(".") || name.includes("/")) {
      throw new ProjectError(
        localize(
          `Component mount name "${name}" cannot contain "." or "/"; use the component's own convex.config.ts for nested components`,
          `组件挂载名 "${name}" 不能包含 "." 或 "/"；嵌套组件请使用组件自己的 convex.config.ts`,
        ),
      );
    }
    if (seen.has(name)) {
      throw new ProjectError(
        localize(`Duplicate component mount name: ${name}`, `组件挂载名重复：${name}`),
      );
    }
    seen.add(name);
    const path = prefix ? `${prefix}.${name}` : name;

    const componentFiles = discoverSourceFiles(componentConvexDir);
    const schemaPath = componentFiles.find((file) =>
      /(^|\/)schema\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file),
    );
    let schemaExportName: "default" | "schema" | undefined;
    if (schemaPath) {
      const loaded = await importModule(schemaPath, rootDir);
      schemaExportName = loaded.default !== undefined ? "default" : "schema";
    }

    // 本地组件的函数模块可能 import "./_generated/server"（Convex 习惯）；
    // 干净检出时该文件还不存在，先按需 bootstrap，避免 codegen 被卡住。
    const needsServerBootstrap = componentFiles.some((file) => {
      try {
        // 兼容 `./_generated/server`、嵌套目录的 `../_generated/server`，
        // 以及 `./_generated/api`（本地组件在干净检出时两者都可能缺失）。
        return /["'](\.\.?\/)*_generated\/(server|api)/.test(
          readFileSync(file, "utf8"),
        );
      } catch {
        return false;
      }
    });
    if (needsServerBootstrap) {
      await ensureGeneratedServer(componentConvexDir, { api: true });
    }

    const modules = (
      await Promise.all(
        componentFiles
          .filter((file) => file !== schemaPath)
          .map(async (file) => {
            const loaded = await importModule(file, rootDir);
            return {
              name: moduleName(componentConvexDir, file),
              filePath: file,
              functions: collectFunctions(loaded),
            };
          }),
      )
    )
      .filter((module) => module.name.length > 0)
      .sort((left, right) => left.name.localeCompare(right.name));

    const children = await loadConfigRegistrations(componentConfigPath, rootDir, path, [
      ...stack,
      absoluteConfig,
    ]);

    // 挂载名与组件模块同名会让生成的引用树互相覆盖（模块 vs 子组件），
    // 与 findModulePathConflicts 的模块路径冲突一样提前报错。
    const moduleRoots = new Set(modules.map((module) => module.name.split("/")[0]!));
    for (const child of children) {
      if (moduleRoots.has(child.name)) {
        throw new ProjectError(
          localize(
            `Component mount name "${child.name}" conflicts with a component module of the same name; rename one of them`,
            `组件挂载名 "${child.name}" 与组件模块 "${child.name}" 冲突，请重命名其中一个`,
          ),
        );
      }
    }

    registrations.push({
      name,
      path,
      defaultName: definedName,
      // 生成文件里记录的是稳定路径：把 Bun `.bun/<版本>+<哈希>/` 换成
      // `node_modules/<包名>/`，避免重新安装依赖就让 `git diff` 变化。
      // 解析阶段仍使用真实路径，否则嵌套组件的依赖无法从符号链接目录找到。
      configPath: stabilizePackagePath(componentConfigPath, [rootDir]),
      rootDir: componentRoot,
      convexDir: componentConvexDir,
      schemaPath: schemaPath ? stabilizePackagePath(schemaPath, [rootDir]) : undefined,
      schemaExportName,
      modules: modules.map((module) => ({
        ...module,
        filePath: stabilizePackagePath(module.filePath, [rootDir]),
      })),
      children,
    });
  }

  return registrations;
}

/**
 * 去掉 JS / TS 注释，但完整保留字符串和模板字符串。
 *
 * 不能用简单正则直接删 `//`：`{ env: { PREFIX: "a//b" } }` 里的协议
 * 片段也会被删掉，进而破坏后面的括号匹配。这里逐字符扫描，只有真正
 * 位于字符串之外时才跳过注释。
 */
function stripComments(source: string): string {
  let result = "";
  let quote: string | undefined;
  let escaped = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (quote) {
      result += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      result += char;
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
      result += "\n";
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      index += 2;
      while (
        index < source.length &&
        !(source[index] === "*" && source[index + 1] === "/")
      ) {
        index += 1;
      }
      index += 1;
      result += " ";
      continue;
    }
    result += char;
  }
  return result;
}

/** 从字符串字面量起始位置读取内容；不是字符串时返回 undefined。 */
function readStringLiteral(
  source: string,
  start: number,
): { value: string; end: number } | undefined {
  const quote = source[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  let value = "";
  let escaped = false;
  for (let index = start + 1; index < source.length; index++) {
    const char = source[index]!;
    if (escaped) {
      value += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === quote) return { value, end: index + 1 };
    value += char;
  }
  return undefined;
}

/**
 * 读取 `.use(component, options)` 里 **顶层** 的 `name` 选项。
 *
 * 不能直接正则第一个 `name:`：options 可能包含
 * `{ args: { name: "inner" }, name: "outer" }`，嵌套值不该被当成
 * 组件挂载名。
 */
function topLevelComponentName(options: string): string | undefined {
  const objectStart = options.indexOf("{");
  if (objectStart === -1) return undefined;
  let depth = 0;
  let quote: string | undefined;
  let escaped = false;
  for (let index = objectStart; index < options.length; index++) {
    const char = options[index]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char === "}") {
      depth -= 1;
      if (depth === 0) break;
      continue;
    }
    if (depth !== 1 || char !== "n") continue;
    if (!options.startsWith("name", index)) continue;
    const before = options[index - 1];
    if (before && before !== "{" && before !== "," && !/\s/.test(before)) continue;
    let cursor = index + 4;
    while (cursor < options.length && /\s/.test(options[cursor]!)) cursor += 1;
    if (options[cursor] !== ":") continue;
    cursor += 1;
    while (cursor < options.length && /\s/.test(options[cursor]!)) cursor += 1;
    const literal = readStringLiteral(options, cursor);
    if (literal) return literal.value;
  }
  return undefined;
}

/**
 * 扫描 `component.use(...)` 调用。
 *
 * 不能简单用正则匹配到第一个 `)`：npm 组件经常把 env / args 对象作为
 * 第二个参数（例如 `use(workpool, { env: { LOG_LEVEL: ... } })`）。这里
 * 按括号配对找到完整的参数文本，再从中提取 `name: "..."` 别名。
 */
function findComponentUses(
  source: string,
): Array<{ identifier: string; options: string }> {
  const result: Array<{ identifier: string; options: string }> = [];
  // npm 包里的 config 注释经常出现 `app.use(workpool, ...)` 示例，不能
  // 把它当成真实注册。这里只剥离真正的注释，保留字符串里的 "//"，
  // 否则 `{ env: { PREFIX: "a//b" } }` 会把后面的括号一起吃掉。
  const code = stripComments(source);
  const pattern = /\.use\(\s*([A-Za-z_$][\w$]*)/g;
  for (const match of code.matchAll(pattern)) {
    const openIndex = code.indexOf("(", match.index ?? 0);
    if (openIndex === -1) continue;
    let depth = 1;
    let quote: string | undefined;
    let escaped = false;
    let closeIndex = -1;
    for (let index = openIndex + 1; index < code.length; index++) {
      const char = code[index]!;
      if (quote) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === quote) quote = undefined;
        continue;
      }
      if (char === '"' || char === "'" || char === "`") {
        quote = char;
        continue;
      }
      if (char === "(") depth += 1;
      else if (char === ")") {
        depth -= 1;
        if (depth === 0) {
          closeIndex = index;
          break;
        }
      }
    }
    if (closeIndex === -1) continue;
    result.push({
      identifier: match[1]!,
      options: code.slice(openIndex + 1, closeIndex),
    });
  }
  return result;
}

/**
 * 把 Bun 安装器返回的真实路径还原成包管理器提供的稳定符号链接路径。
 *
 * Bun 把依赖放在 `node_modules/.bun/<包名>@<版本>+<内容哈希>/node_modules/`
 * 下，`require.resolve` 默认返回这个真实路径。codegen 会把组件的
 * schema / 函数模块路径写进已提交的 `_generated/components.ts`，一旦
 * 路径里带上版本或内容哈希，重新安装依赖（例如 CI 上）就会让同样的源码
 * 生成出不同的 import 路径，`git diff --exit-code` 随之失败。
 *
 * 因此这里按「包内相对路径」反查项目里的符号链接目录
 * （`node_modules/<包名>/...`），输出只和包名、文件位置有关。
 * 找不到对应符号链接时退回真实路径，保证 codegen 仍然可用。
 *
 * @param resolvedPath `require.resolve` 得到的绝对路径
 * @param searchDirs 依次尝试的起始目录（项目根目录优先，其次组件所在目录）
 */
export function stabilizePackagePath(
  resolvedPath: string,
  searchDirs: string[],
): string {
  const bunMarker = `${sep}node_modules${sep}.bun${sep}`;
  const markerIndex = resolvedPath.indexOf(bunMarker);
  if (markerIndex === -1) return resolvedPath;

  // `.bun` 之后形如 `<包名>@<版本>+<哈希>/node_modules/<包内路径>`；
  // 取第二段 `node_modules/` 之后的部分，就是包内的相对路径。
  const storeRelative = resolvedPath.slice(markerIndex + bunMarker.length);
  const innerMarker = `${sep}node_modules${sep}`;
  const innerIndex = storeRelative.indexOf(innerMarker);
  if (innerIndex === -1) return resolvedPath;
  const packageRelative = storeRelative.slice(innerIndex + innerMarker.length);

  for (const startDir of searchDirs) {
    let current = resolve(startDir);
    for (;;) {
      const candidate = join(current, "node_modules", packageRelative);
      if (existsSync(candidate)) return candidate;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  return resolvedPath;
}

/**
 * 解析组件 import spec。
 *
 * - 相对路径：支持省略扩展名 / index（本地 `components/` 目录）；
 * - npm 包：通过 Node/Bun 的 `require.resolve` 解析 package exports，
 *   例如 `@convex-dev/workflow/convex.config`。
 *
 * npm 包解析结果保持真实路径（见 {@link stabilizePackagePath}），
 * 因为嵌套组件需要在真实安装目录里继续解析自己的依赖；生成文件里的
 * 路径会在注册组件时单独归一化。
 */
function resolveComponentSpec(spec: string, baseDir: string): string | undefined {
  if (!spec.startsWith(".")) {
    try {
      const require = createRequire(join(baseDir, "package.json"));
      return require.resolve(spec);
    } catch {
      return undefined;
    }
  }
  const absolute = resolve(baseDir, spec);
  const candidates = [
    absolute,
    `${absolute}.ts`,
    `${absolute}.tsx`,
    `${absolute}.mts`,
    `${absolute}.cts`,
    `${absolute}.js`,
    `${absolute}.mjs`,
    `${absolute}.cjs`,
    join(absolute, "convex.config.ts"),
    join(absolute, "convex.config.js"),
    join(absolute, "index.ts"),
    join(absolute, "index.js"),
  ];
  return candidates.find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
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
          localize(
            `${module.relativePath} conflicts with ${prefix}: a path cannot be both a module and a directory`,
            `${module.relativePath} 与 ${prefix} 冲突：同一路径不能既是模块又是目录`,
          ),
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
  return sourceFiles.find((file) =>
    /(^|\/)schema\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file),
  );
}

/** 动态 import 一个源码文件，并把加载错误包装成可读信息。 */
async function importModule(
  filePath: string,
  rootDir: string,
): Promise<Record<string, unknown>> {
  const displayPath = relative(rootDir, filePath).split(sep).join("/");
  try {
    // 使用 file URL 可以正确处理空格、中文路径和 Windows 盘符。
    return (await import(pathToFileURL(filePath).href)) as Record<string, unknown>;
  } catch (error) {
    throw new ProjectError(
      localize(
        `Failed to load module ${displayPath}: ${error instanceof Error ? error.message : String(error)}`,
        `加载模块 ${displayPath} 失败：${error instanceof Error ? error.message : String(error)}`,
      ),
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
    localize(
      `${relative(rootDir, schemaPath).split(sep).join("/")} must default-export the result of defineSchema(...).`,
      `${relative(rootDir, schemaPath).split(sep).join("/")} 必须默认导出 defineSchema(...) 的结果。`,
    ),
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
function readFunctionMeta(value: unknown): Omit<FunctionExport, "name"> | undefined {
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

  // Convex 官方 builder 的函数对象把 handler 放在 `_handler`，Vultro 的放在 `handler`。
  if (typeof record.handler !== "function" && typeof record._handler !== "function") {
    return undefined;
  }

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
async function ensureGeneratedServer(
  convexDir: string,
  options: { api?: boolean } = {},
): Promise<void> {
  const generatedDir = join(convexDir, "_generated");
  const serverJs = join(generatedDir, "server.js");
  const apiJs = join(generatedDir, "api.js");
  if (existsSync(serverJs) && (!options.api || existsSync(apiJs))) return;

  const { renderServerJs, renderApiBootstrapJs } = await import("./codegen-content.ts");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(generatedDir, { recursive: true });
  if (!existsSync(serverJs)) {
    writeFileSync(serverJs, renderServerJs(), "utf8");
  }
  // 本地组件的函数模块还可能 import "./_generated/api"（例如通过
  // components.x 引用兄弟组件）；codegen 会在生成阶段覆盖成完整版本。
  if (options.api && !existsSync(apiJs)) {
    writeFileSync(apiJs, renderApiBootstrapJs(), "utf8");
  }
}

/** 读取文本文件；check 的静态扫描使用。 */
export function readSource(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}
