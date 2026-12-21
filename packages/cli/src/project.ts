import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as nodeModule from "node:module";
import { createRequire } from "node:module";
import { enableConvexWasmImports } from "./convex-wasm.ts";
import { localize } from "./i18n.ts";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { readSchema, type AnyValidator, type SchemaInfo } from "@vultro/core";

/**
 * Project discovery and module loading.
 *
 * The CLI reuses the user's real code instead of parsing an AST:
 * - Running `defineSchema()` yields tables / indexes / validators directly;
 * - Functions returned by `query()` / `mutation()` carry `_type` /
 *   `_visibility` metadata, so codegen never has to infer export types.
 *
 * The cost is that loading a module executes its top-level code. Convex's own
 * codegen also runs modules to read function metadata, so we stay consistent;
 * any top-level side effects belong inside handlers instead.
 */

/** Supported source extensions. */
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

/** Metadata of a user function export. */
export interface FunctionExport {
  /** Export name, e.g. `send`. */
  name: string;
  kind: "query" | "mutation" | "action" | "httpAction";
  visibility: "public" | "internal";
  argsValidator?: AnyValidator;
  returnsValidator?: AnyValidator;
}

/** A single `convex/` module. */
export interface ConvexModule {
  /** Path relative to `convex/` (no extension, `/` separators), e.g. `admin/users`. */
  name: string;
  /** Path relative to the project root, used in error messages. */
  relativePath: string;
  /** Absolute path. */
  filePath: string;
  functions: FunctionExport[];
  /** 原始模块命名空间（已 import）；dev runtime 直接注册到 Engine，避免重复加载。 */
  raw: Record<string, unknown>;
}

/** Loose shape of the raw schema; only used to read the metadata check needs. */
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

/** A component discovered through `convex/convex.config.ts`. */
export interface ProjectComponent {
  /** Mount name within the current level (`app.use(component, { name })` or the default). */
  name: string;
  /** Full component path, e.g. `counter` or `counter.notes`. */
  path: string;
  /** Default name from defineComponent("..."). */
  defaultName: string;
  /** The component's own `convex.config.ts`. */
  configPath: string;
  /** Component package root (the directory containing convex/). */
  rootDir: string;
  /** The component's convex/ directory. */
  convexDir: string;
  schemaPath?: string;
  schemaExportName?: "default" | "schema";
  /** 组件的原始 schema 定义（已 import），dev runtime 用。 */
  rawSchema?: unknown;
  /** The component's function modules (excluding schema / _generated). */
  modules: Array<{
    name: string;
    filePath: string;
    /** Function export metadata, used to build the typed component reference tree. */
    functions: FunctionExport[];
    /** 原始模块命名空间（已 import）。 */
    raw: Record<string, unknown>;
  }>;
  /** Child components mounted by this component. */
  children: ProjectComponent[];
}

export interface ConvexProject {
  /** Project root containing `convex/` (absolute path). */
  rootDir: string;
  /** The `convex/` directory (absolute path). */
  convexDir: string;
  /** `convex/schema.ts`, when present. */
  schemaPath?: string;
  /** `convex/crons.ts`, when present；默认导出传给引擎的 cron 调度器。 */
  cronsPath?: string;
  /** `convex/crons.ts` 的默认导出（`cronJobs()` 对象）。 */
  crons?: unknown;
  /** Whether the schema module uses a default export or a named `schema` export. */
  schemaExportName?: "default" | "schema";
  /** Raw schema definition. */
  rawSchema?: RawSchemaLike;
  /** Normalized schema. */
  schema: SchemaInfo;
  /** All modules containing functions, sorted by path. */
  modules: ConvexModule[];
  /** All source files (including helpers / schema without functions), for static scans. */
  sourceFiles: string[];
  /** Modules that failed to load; check reports each one, codegen refuses to generate. */
  moduleErrors: ModuleLoadError[];
  /** Components mounted in `convex/convex.config.ts`. */
  components: ProjectComponent[];
}

/** Load error for a single module. */
export interface ModuleLoadError {
  /** Path relative to the project root. */
  relativePath: string;
  message: string;
}

export class ProjectError extends Error {}

export interface LoadProjectOptions {
  /** Starting directory; defaults to the current working directory. */
  dir?: string;
  /**
   * The first codegen run must create `_generated/server.js` first, otherwise
   * the `import { query } from "./_generated/server"` at the top of user
   * modules fails to load. check never writes files, so it passes false.
   */
  bootstrapGeneratedServer?: boolean;
  /**
   * Clears the module cache for project sources before importing them.
   *
   * Long-lived processes (Vite dev server / tests) call codegen repeatedly;
   * the runtime `import()` cache does not invalidate on file changes, so
   * without clearing it stale modules are read forever. For a one-shot CLI
   * run clearing costs almost nothing, so it defaults to on.
   */
  refreshModules?: boolean;
  /**
   * 模块版本号；传入后所有项目模块都以 `?v=<版本>` 导入。
   *
   * 长驻进程（Vite dev server）在 Node 下无法清空 ESM 缓存，用 URL 版本号
   * 让整个项目模块图重新加载；Bun 下也可用（配合 refreshModules 清缓存）。
   */
  moduleVersion?: string | number;
}

/**
 * Clears cached modules loaded from the `roots` directories (excluding
 * `node_modules`).
 *
 * Bun also registers ESM `import()` results in `require.cache`; deleting an
 * entry makes the next `import()` re-read from disk. Node's ESM cache is not
 * exposed and cannot be invalidated, so this only works on Bun (other runtimes
 * return 0 and the caller falls back to a child process).
 *
 * Only project sources are cleared, so dependencies such as `@vultro/core` and
 * `convex` are not re-evaluated; doing so would break module singletons (e.g.
 * `instanceof` checks and runtime global state).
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
 * Walks up from an arbitrary directory to find the project root containing
 * `convex/`.
 *
 * This lets `vultro codegen` run inside a subdirectory, matching `convex`'s
 * "search upward from the current directory" behavior.
 */
export function findProjectDir(start = process.cwd()): string {
  let current = resolve(start);

  // If the user passed the `convex/` directory itself, the project root is its
  // parent directory.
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

/** Recursively lists source files under `convex/`. */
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
      // App / component convex.config.ts files are parsed statically by the
      // CLI; importing them would trigger defineApp().use()'s dependency on
      // build-time metadata.
      if (/^convex\.config\.[^.]+$/.test(entry.name)) continue;
      // `auth.config.ts` is Convex's identity-provider config, not a function
      // module, and it is not Vultro runtime config (Vultro validates tokens the
      // deployment issues itself). Loading it would just fail on missing env
      // vars such as CONVEX_CLOUD_URL.
      if (/^auth\.config\.[^.]+$/.test(entry.name)) continue;
      // Test files are not Convex modules; loading them would drag in
      // bun:test and similar side effects.
      if (/\.(test|spec)\.[^.]+$/.test(entry.name)) continue;

      files.push(fullPath);
    }
  };

  walk(convexDir);
  return files.sort((left, right) => left.localeCompare(right));
}

/**
 * Loads the project schema and function modules.
 *
 * Any module load failure raises `ProjectError` including the relative path,
 * so users never see a bare `Cannot find module`.
 */
export async function loadProject(
  options: LoadProjectOptions = {},
): Promise<ConvexProject> {
  const rootDir = findProjectDir(options.dir);
  const convexDir = join(rootDir, "convex");
  const sourceFiles = discoverSourceFiles(convexDir);

  if (options.bootstrapGeneratedServer) {
    // 应用模块经常 `import { api, components } from "./_generated/api"`（例如
    // http.ts 引用组件）。这类项目首次 codegen 时 api.js 还不存在，模块加载会
    // 失败，所以先写一个 bootstrap 版本；生成完成后会被完整版本覆盖。
    // 没有这种 import 的项目保持原行为：首次运行全部标记为 created。
    await ensureGeneratedServer(convexDir, {
      api: needsApiBootstrap(sourceFiles),
    });
  }

  // Long-lived processes must drop stale modules, otherwise edits still read
  // the version loaded first. The whole project root is cleared (skipping
  // node_modules): user modules often import shared validators from the
  // project, and clearing only `convex/` would leave those stale.
  if (options.refreshModules !== false) {
    clearModuleCache([rootDir]);
  }

  const schemaPath = findSchemaFile(sourceFiles);
  const cronsPath = findCronsFile(sourceFiles);
  let crons: unknown;
  let schemaExportName: "default" | "schema" | undefined;
  let rawSchema: RawSchemaLike | undefined;
  let schema: SchemaInfo = readSchema(undefined);

  if (schemaPath) {
    const loaded = await importModule(schemaPath, rootDir, options.moduleVersion);
    const candidate = pickSchemaExport(loaded, schemaPath, rootDir);
    schemaExportName = loaded.default !== undefined ? "default" : "schema";
    if (candidate !== undefined) {
      rawSchema = candidate as RawSchemaLike;
      schema = readSchema(candidate as Parameters<typeof readSchema>[0]);
    }
  }

  if (cronsPath) {
    // 与 schema 一样单独加载；crons.ts 不包含可调用函数，不进入 modules。
    const loaded = await importModule(cronsPath, rootDir, options.moduleVersion);
    crons = loaded.default ?? loaded.crons;
  }

  const modules: ConvexModule[] = [];
  const moduleErrors: ModuleLoadError[] = [];

  for (const filePath of sourceFiles) {
    if (filePath === schemaPath || filePath === cronsPath) continue;

    let loaded: Record<string, unknown>;
    try {
      loaded = await importModule(filePath, rootDir, options.moduleVersion);
    } catch (error) {
      // A single module failure must not abort the whole check; record it and
      // keep loading the rest so users see every problem at once. codegen
      // refuses to generate when any of these are present.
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
      raw: loaded,
    });
  }

  modules.sort((left, right) => left.name.localeCompare(right.name));

  const components = await loadComponentRegistrations(
    convexDir,
    rootDir,
    options.moduleVersion,
  );

  return {
    rootDir,
    convexDir,
    schemaPath,
    cronsPath,
    crons,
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
 * Statically parses `defineApp()` / `app.use(...)` in
 * `convex/convex.config.ts`.
 *
 * The config module is never executed (`defineApp().use()` depends on the
 * `componentDefinitionPath` Convex injects at build time); only imports and use
 * declarations are parsed, then the component package directory is visited to
 * read its own schema / function modules.
 *
 * Parsing is recursive: a `.use(...)` inside a component config produces a
 * `parent.child` child component. Circular mounts (A uses B, B uses A) are
 * detected and reported so generation cannot nest infinitely.
 */
async function loadComponentRegistrations(
  convexDir: string,
  rootDir: string,
  moduleVersion?: string | number,
): Promise<ProjectComponent[]> {
  const configPath = findConfigPath(convexDir);
  if (!configPath) return [];
  return loadConfigRegistrations(configPath, rootDir, "", [], moduleVersion);
}

/** Finds convex.config.* in a directory. */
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

/** Recursively parses `.use(...)` calls in one config file. */
async function loadConfigRegistrations(
  configPath: string,
  rootDir: string,
  prefix: string,
  stack: string[],
  moduleVersion?: string | number,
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
    // Local components follow the `<root>/convex/` convention; npm packages
    // usually emit compiled output straight into `dist/component/` (schema.js
    // sits next to the function modules). When there is no `convex/`
    // subdirectory, the config's own directory is treated as the module dir.
    // schema is optional: a component may only have functions, no tables.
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
    let rawSchema: unknown;
    if (schemaPath) {
      const loaded = await importModule(schemaPath, rootDir, moduleVersion);
      schemaExportName = loaded.default !== undefined ? "default" : "schema";
      rawSchema = loaded.default ?? loaded.schema;
    }

    // Local component function modules may import "./_generated/server" (the
    // Convex convention); that file does not exist in a clean checkout, so
    // bootstrap it on demand to keep codegen unblocked.
    const needsServerBootstrap = componentFiles.some((file) => {
      try {
        // Covers `./_generated/server`, `../_generated/server` from nested
        // directories, and `./_generated/api` (a clean checkout of a local
        // component may lack both).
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
            const loaded = await importModule(file, rootDir, moduleVersion);
            return {
              name: moduleName(componentConvexDir, file),
              filePath: file,
              functions: collectFunctions(loaded),
              raw: loaded,
            };
          }),
      )
    )
      .filter((module) => module.name.length > 0)
      .sort((left, right) => left.name.localeCompare(right.name));

    const children = await loadConfigRegistrations(
      componentConfigPath,
      rootDir,
      path,
      [...stack, absoluteConfig],
      moduleVersion,
    );

    // A mount name matching a component module name makes the generated
    // reference tree collide (module vs child component), so fail early much
    // like findModulePathConflicts does for module paths.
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
      ...(rawSchema !== undefined ? { rawSchema } : {}),
      path,
      defaultName: definedName,
      // Generated files record stable paths: Bun's `.bun/<version>+<hash>/`
      // becomes `node_modules/<pkg>/` so reinstalling dependencies does not
      // change `git diff`. Resolution still uses real paths, otherwise nested
      // components could not find their own dependencies from a symlinked dir.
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
 * Strips JS / TS comments while preserving strings and template literals.
 *
 * A naive regex removing `//` would also eat the protocol fragment in
 * `{ env: { PREFIX: "a//b" } }` and break the later parenthesis matching. This
 * scans character by character and only skips comments that really sit outside
 * strings.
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

/** Reads a string literal starting at `start`; returns undefined when it is not a string. */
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
 * Reads the **top-level** `name` option of `.use(component, options)`.
 *
 * Regexing the first `name:` is wrong: options may look like
 * `{ args: { name: "inner" }, name: "outer" }`, and a nested value must not be
 * treated as the component mount name.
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
 * Scans `component.use(...)` calls.
 *
 * A regex stopping at the first `)` is not enough: npm components often pass
 * env / args objects as the second argument (e.g.
 * `use(workpool, { env: { LOG_LEVEL: ... } })`). This matches parentheses to
 * find the full argument text, then extracts the `name: "..."` alias from it.
 */
function findComponentUses(
  source: string,
): Array<{ identifier: string; options: string }> {
  const result: Array<{ identifier: string; options: string }> = [];
  // Config comments in npm packages often contain `app.use(workpool, ...)`
  // examples, which must not count as real registrations. Only real comments
  // are stripped here, keeping "//" inside strings, otherwise
  // `{ env: { PREFIX: "a//b" } }` would swallow the following parentheses.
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
 * Maps the real path returned by Bun's installer back to the stable symlink
 * path the package manager exposes.
 *
 * Bun stores dependencies under
 * `node_modules/.bun/<pkg>@<version>+<content hash>/node_modules/`, and
 * `require.resolve` returns that real path by default. codegen writes the
 * component schema / module paths into the committed
 * `_generated/components.ts`; once a path carries a version or content hash,
 * reinstalling dependencies (on CI, say) makes the same sources generate
 * different import paths and `git diff --exit-code` fails.
 *
 * So the package-internal relative path is used to look up the project's
 * symlink directory (`node_modules/<pkg>/...`); the result depends only on the
 * package name and file location. When no symlink is found the real path is
 * returned so codegen still works.
 *
 * @param resolvedPath Absolute path returned by `require.resolve`
 * @param searchDirs Directories to try in order (project root first, then the component directory)
 */
export function stabilizePackagePath(
  resolvedPath: string,
  searchDirs: string[],
): string {
  const bunMarker = `${sep}node_modules${sep}.bun${sep}`;
  const markerIndex = resolvedPath.indexOf(bunMarker);
  if (markerIndex === -1) return resolvedPath;

  // After `.bun` the shape is `<pkg>@<version>+<hash>/node_modules/<inner path>`;
  // everything after the second `node_modules/` is the package-internal path.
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
 * Resolves a component import spec.
 *
 * - Relative paths: extensions / index may be omitted (local `components/`
 *   directories);
 * - npm packages: resolved through Node/Bun `require.resolve` so package
 *   exports apply, e.g. `@convex-dev/workflow/convex.config`.
 *
 * npm results keep their real paths (see {@link stabilizePackagePath}) because
 * nested components must resolve their own dependencies from the real install
 * directory; paths written to generated files are normalized separately when
 * components are registered.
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
 * Detects file / directory name clashes such as `foo.ts` and `foo/bar.ts`.
 *
 * Convex's API tree uses module paths as namespaces; a path cannot be both a
 * function module and a directory. Reporting early beats letting codegen emit
 * broken types.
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

/** Returns whether a path is a directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Finds the schema file among the source files. */
function findSchemaFile(sourceFiles: string[]): string | undefined {
  return sourceFiles.find((file) =>
    /(^|\/)schema\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file),
  );
}

function findCronsFile(sourceFiles: string[]): string | undefined {
  return sourceFiles.find((file) =>
    /(^|\/)crons\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file),
  );
}

/** Node 的同步模块钩子类型（仅 Node >=22.15 提供 registerHooks）。 */
interface NodeResolveContext {
  parentURL?: string;
  conditions?: string[];
}
interface NodeModuleHooksApi {
  registerHooks?: (hooks: {
    resolve: (
      specifier: string,
      context: NodeResolveContext,
      nextResolve: (specifier: string, context: NodeResolveContext) => unknown,
    ) => unknown;
  }) => unknown;
}

let nodeExtensionHooksRegistered = false;

/**
 * 在纯 Node 环境下注册无扩展名导入的后备解析。
 *
 * Convex 用户模块习惯写 `import { query } from "./_generated/server"`，
 * Node ESM 不会自动补 `.js`/`.ts`；Bun 的 import() 则能解析。这里只给项目
 * 相对路径补常见扩展名，不改变 node_modules 的包解析行为。
 */
function ensureNodeExtensionHooks(): void {
  if (process.versions.bun || nodeExtensionHooksRegistered) return;
  const registerHooks = (nodeModule as unknown as NodeModuleHooksApi).registerHooks;
  if (typeof registerHooks !== "function") return;
  nodeExtensionHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const isRelative =
          specifier.startsWith("./") ||
          specifier.startsWith("../") ||
          specifier.startsWith("/");
        const hasExtension = /\.[a-zA-Z0-9]+$/.test(specifier);
        if (!isRelative || hasExtension) throw error;
        for (const extension of [
          ".js",
          ".mjs",
          ".cjs",
          ".ts",
          ".tsx",
          ".mts",
          ".cts",
        ]) {
          try {
            return nextResolve(`${specifier}${extension}`, context);
          } catch {
            // 继续尝试下一个扩展名
          }
        }
        throw error;
      }
    },
  });
}

/** Dynamically imports a source file, wrapping load errors into readable messages. */
async function importModule(
  filePath: string,
  rootDir: string,
  version?: string | number,
): Promise<Record<string, unknown>> {
  const displayPath = relative(rootDir, filePath).split(sep).join("/");
  try {
    ensureNodeExtensionHooks();
    enableConvexWasmImports();
    // A file URL handles spaces, non-ASCII paths and Windows drive letters.
    const href = pathToFileURL(filePath).href;
    const target =
      version === undefined ? href : `${href}?v=${encodeURIComponent(String(version))}`;
    return (await import(target)) as Record<string, unknown>;
  } catch (error) {
    throw new ProjectError(
      localize(
        `Failed to load module ${displayPath}: ${error instanceof Error ? error.message : String(error)}`,
        `加载模块 ${displayPath} 失败：${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}

/** Picks the default export of a schema module (the named `schema` export also works). */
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

/** Collects all Vultro function exports of a module. */
export function collectFunctions(loaded: Record<string, unknown>): FunctionExport[] {
  const functions: FunctionExport[] = [];

  for (const [name, value] of Object.entries(loaded)) {
    const meta = readFunctionMeta(value);
    if (meta) functions.push({ name, ...meta });
  }

  return functions;
}

/** Reads the runtime metadata attached to a function object. */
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

  // Convex's official builders put the handler on `_handler`; Vultro uses `handler`.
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

/** Turns an absolute path into a module name such as `admin/users`. */
function moduleName(convexDir: string, filePath: string): string {
  const relativePath = relative(convexDir, filePath);
  const withoutExtension = relativePath.slice(0, -extname(relativePath).length);
  return withoutExtension.split(sep).join("/");
}

/**
 * On the first codegen run `_generated/server.js` may not exist yet for user
 * modules.
 *
 * A minimal server.js (identical to the final generated content) is written
 * first so `import` succeeds; `server.d.ts` / `api.d.ts` / `dataModel.d.ts`
 * are still produced by codegen afterwards, avoiding a half-written type layer.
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
  // Local component modules may also import "./_generated/api" (e.g. to
  // reference a sibling component via components.x); codegen overwrites it
  // with the full version during generation.
  if (options.api && !existsSync(apiJs)) {
    writeFileSync(apiJs, renderApiBootstrapJs(), "utf8");
  }
}

/** 模块里是否 import 了 `./_generated/api`；这类项目首次 codegen 要先写 bootstrap。 */
function needsApiBootstrap(files: string[]): boolean {
  return files.some((file) =>
    /["'][^"']*_generated\/api(?:\.js)?["']/.test(readSource(file)),
  );
}

/** Reads a text file; used by check's static scans. */
export function readSource(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}
