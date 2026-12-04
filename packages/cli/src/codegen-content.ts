import { join, relative, resolve, sep } from "node:path";
import type { SchemaInfo, TableInfo } from "@vultro/core";
import type {
  ConvexModule,
  ConvexProject,
  FunctionExport,
  ProjectComponent,
} from "./project.ts";

/**
 * 生成 `convex/_generated/` 下的文件内容。
 *
 * 所有渲染函数都是纯函数：不读写文件，方便在测试里直接断言字符串，
 * 也方便 check 在内存中比较“磁盘上的生成文件是否过期”。
 */

/** 生成文件统一使用的免责声明。 */
const GENERATED_HEADER = `/* eslint-disable */
/**
 * 此文件由 \`vultro codegen\` 生成，请勿手动修改。
 * 重新生成：vultro codegen
 */
`;

export interface GeneratedFile {
  /** 相对 `convex/_generated/` 的文件名。 */
  fileName: string;
  content: string;
}

/** 生成 server.js：把函数构建器指向 @vultro/core 的运行时实现。 */
export function renderServerJs(): string {
  return `${GENERATED_HEADER}
import {
  action,
  httpAction,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "@vultro/core";

export {
  action,
  httpAction,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
};

/**
 * 表定义与 schema 完全复用官方 convex/server 的类型和实现。
 * 本项目不依赖任何 @concavejs/* 包。
 */
export { defineSchema, defineTable } from "convex/server";

/**
 * 用户函数可读取的环境变量。
 *
 * Cloudflare Worker 的 env 绑定由平台注入；这里保留 process.env 兼容层，
 * 让本地 Bun 测试和 Worker 运行时都能读到同名变量。
 */
export const env =
  typeof process !== "undefined" && process.env ? process.env : {};
`;
}

/** 生成 server.d.ts：直接复用官方 Convex 的 builder / ctx 类型。 */
export function renderServerDts(): string {
  return `${GENERATED_HEADER}
import type {
  ActionBuilder,
  GenericActionCtx,
  GenericDatabaseReader,
  GenericDatabaseWriter,
  GenericMutationCtx,
  GenericQueryCtx,
  HttpActionBuilder,
  MutationBuilder,
  QueryBuilder,
} from "convex/server";
import type { DataModel } from "./dataModel.js";

/** 公开 query。 */
export declare const query: QueryBuilder<DataModel, "public">;

/** 内部 query，只能通过 ctx.runQuery(internal.xxx, ...) 调用。 */
export declare const internalQuery: QueryBuilder<DataModel, "internal">;

/** 公开 mutation。 */
export declare const mutation: MutationBuilder<DataModel, "public">;

/** 内部 mutation。 */
export declare const internalMutation: MutationBuilder<DataModel, "internal">;

/** 公开 action。 */
export declare const action: ActionBuilder<DataModel, "public">;

/** 内部 action。 */
export declare const internalAction: ActionBuilder<DataModel, "internal">;

/** HTTP action 构建器。 */
export declare const httpAction: HttpActionBuilder;

/** 表 / schema 定义。 */
export { defineSchema, defineTable } from "convex/server";

/** 运行时环境变量。 */
export declare const env: Record<string, string | undefined>;

/** 常用 ctx 类型别名。 */
export type QueryCtx = GenericQueryCtx<DataModel>;
export type MutationCtx = GenericMutationCtx<DataModel>;
export type ActionCtx = GenericActionCtx<DataModel>;
export type DatabaseReader = GenericDatabaseReader<DataModel>;
export type DatabaseWriter = GenericDatabaseWriter<DataModel>;
`;
}

/** 组件引用路径。 */
function componentReferencePath(component: ProjectComponent): string {
  // 嵌套组件路径用 `.`：core 的 `Runtime.component()` 会按 `.` / `/` 逐段
  // 查找子组件，而 `parseReferencePath()` 把第一段当作组件名。用点号可以让
  // `components.workflow.workpool.complete` 这类引用直接落到子组件。
  return `_reference/childComponent/${component.path}`;
}

/**
 * 组件引用树节点。
 *
 * `leaf` 表示这个节点本身是一个可调用的函数引用（`makeComponentReference`），
 * 同时还可以携带子节点——处理 `items.ts` 导出 `get`、`items/get.ts` 导出
 * `list` 这种「函数名与模块路径冲突」的情况，两个访问路径都保留。
 */
interface ComponentRefNode {
  /** 该节点对应的引用路径（叶子节点是完整的函数引用路径）。 */
  path: string;
  children: Map<string, ComponentRefNode>;
  leaf?: { kind: FunctionExport["kind"]; referencePath: string };
}

/** 把一个函数模块的导出插入引用树。 */
function insertModuleFunctions(
  node: ComponentRefNode,
  module: { name: string; functions: FunctionExport[] },
): void {
  let current = node;
  let path = node.path;
  for (const segment of module.name.split("/")) {
    path = `${path}/${segment}`;
    let next = current.children.get(segment);
    if (!next) {
      next = { path, children: new Map() };
      current.children.set(segment, next);
    }
    current = next;
  }
  for (const fn of module.functions) {
    // 组件引用树里不包含 httpAction：它不是可调用的 FunctionReference，
    // 也不能通过 ctx.runQuery / runMutation 调用（HTTP 路由仍会注册）。
    if (fn.kind === "httpAction") continue;
    const referencePath = `${path}/${fn.name}`;
    let leafNode = current.children.get(fn.name);
    if (!leafNode) {
      leafNode = { path: referencePath, children: new Map() };
      current.children.set(fn.name, leafNode);
    }
    leafNode.leaf = { kind: fn.kind, referencePath };
  }
}

/** 把组件（含递归子组件）的全部函数模块插入引用树。 */
function insertComponentFunctions(
  component: ProjectComponent,
  parentNode: ComponentRefNode,
): void {
  let node = parentNode.children.get(component.name);
  if (!node) {
    // 嵌套组件的引用路径用 `.` 连接（见 componentReferencePath 的注释），
    // 让 parseReferencePath() 的第一段正好是完整组件路径。
    node = {
      path: `${parentNode.path}.${component.name}`,
      children: new Map(),
    };
    parentNode.children.set(component.name, node);
  }
  for (const module of component.modules) {
    insertModuleFunctions(node, module);
  }
  for (const child of component.children) {
    insertComponentFunctions(child, node);
  }
}

/** 剪掉没有任何函数导出的空节点（模块可能只是 helper / 常量）。 */
function pruneRefNode(node: ComponentRefNode): boolean {
  for (const [name, child] of [...node.children.entries()]) {
    if (pruneRefNode(child)) node.children.delete(name);
  }
  return node.children.size === 0 && !node.leaf;
}

/** 构建一个顶层组件的完整引用树。 */
function buildComponentRefTree(component: ProjectComponent): ComponentRefNode {
  const root: ComponentRefNode = {
    path: componentReferencePath(component),
    children: new Map(),
  };
  for (const module of component.modules) {
    insertModuleFunctions(root, module);
  }
  for (const child of component.children) {
    insertComponentFunctions(child, root);
  }
  pruneRefNode(root);
  return root;
}

/** 渲染引用树的 JS 对象（makeComponentReference 节点）。 */
function renderRefNodeJs(node: ComponentRefNode, pad: string): string {
  const childPad = `${pad}  `;
  const entries = [...node.children.entries()].map(
    ([name, child]) =>
      `${childPad}${JSON.stringify(name)}: ${renderRefNodeJs(child, childPad)}`,
  );
  if (!node.leaf) {
    // 纯命名空间节点（组件根 / 中间模块目录）。
    return `makeComponentReference(${JSON.stringify(node.path)}, {\n${entries.join(",\n")}\n${pad}})`;
  }
  if (entries.length === 0) {
    return `makeComponentReference(${JSON.stringify(node.path)})`;
  }
  // 可调用函数同时带子节点：items.get 与 items.get.list 并存。
  return `makeComponentReference(${JSON.stringify(node.path)}, {\n${entries.join(",\n")}\n${pad}})`;
}

/**
 * bootstrap 用的最小 api.js：只提供 anyApi / componentsGeneric 代理。
 *
 * 仅在「本地组件模块 import 了 ./_generated/api，但干净检出还没有生成
 * 文件」时写入，让模块 import 能成功；真正的 api.js（静态引用树 + 类型）
 * 由 codegen 生成阶段覆盖。
 */
export function renderApiBootstrapJs(): string {
  return `${GENERATED_HEADER}
import { anyApi, componentsGeneric } from "convex/server";

export const api = anyApi;
export const internal = anyApi;
export const components = componentsGeneric();
`;
}

/** 生成 api.js：app 模块用 anyApi，组件用静态引用树。 */
export function renderApiJs(components: ProjectComponent[] = []): string {
  const entries = components
    .map((component) => {
      const tree = buildComponentRefTree(component);
      return `  ${JSON.stringify(component.name)}: ${renderRefNodeJs(tree, "  ")},`;
    })
    .join("\n");
  return `${GENERATED_HEADER}
import { anyApi } from "convex/server";

const toReferencePath = Symbol.for("toReferencePath");

function makeComponentReference(referencePath, children) {
  const node = {
    ...children,
    [toReferencePath]: referencePath,
    [Symbol.toStringTag]: "FunctionReference",
  };
  // 静态树 + 动态兜底：codegen 之后的未知属性（例如刚新增的模块）也会
  // 构造出正确的引用，与官方 componentsGeneric() 的行为一致。
  return new Proxy(node, {
    get(target, prop) {
      // 只认自己的属性；继承属性（constructor 等）走动态兜底。
      if (Object.hasOwn(target, prop)) return target[prop];
      if (typeof prop === "string") {
        return makeComponentReference(referencePath + "/" + prop);
      }
      return undefined;
    },
  });
}

/** 公开函数引用（anyApi 与 Convex 官方客户端的 getFunctionName() 兼容）。 */
export const api = anyApi;
export const internal = anyApi;

/** 组件函数引用树，形状与 Convex / @concavejs/cli codegen 一致。 */
export const components = {
${entries}
};
`;
}

/** 渲染引用树的 TypeScript 类型。 */
function renderRefNodeDts(node: ComponentRefNode, pad: string): string {
  const childPad = `${pad}  `;
  const entries = [...node.children.entries()].map(
    ([name, child]) =>
      `${childPad}${JSON.stringify(name)}: ${renderRefNodeDts(child, childPad)};`,
  );
  const objectType = entries.length === 0 ? "{}" : `{\n${entries.join("\n")}\n${pad}}`;
  if (!node.leaf) return objectType;
  const refType = `FunctionReference<${JSON.stringify(node.leaf.kind)}, "internal", any, any>`;
  // 叶子函数同时带子节点：用交叉类型保留两个访问路径。
  return entries.length === 0 ? refType : `${refType} & ${objectType}`;
}

/** 生成 api.d.ts 需要的模块变量名。 */
/** 生成 api.d.ts 需要的模块变量名。 */
interface ModuleImport {
  module: ConvexModule;
  variable: string;
}

/** 为模块生成合法且唯一的 TypeScript 标识符。 */
function moduleImports(modules: ConvexModule[]): ModuleImport[] {
  const used = new Set<string>();
  return modules.map((module) => {
    let base = module.name.replace(/[^A-Za-z0-9_$]/g, "_");
    if (!/^[A-Za-z_$]/.test(base)) base = `_${base}`;

    let variable = base;
    let suffix = 2;
    while (used.has(variable)) {
      variable = `${base}_${suffix++}`;
    }
    used.add(variable);
    return { module, variable };
  });
}

/**
 * 把 `convex.config.ts` 中 mount 的组件生成成 manifest。
 *
 * 参考 `@concavejs/cli`：组件清单是构建期产物，放在隐藏目录
 * `node_modules/.vultro/` 里，不进 `convex/_generated/`。Vite 插件 / 自定义
 * 入口读取这份 manifest，在编译期生成静态 import 并把注册对象传给
 * `createRuntime({ components })`。
 *
 * 路径都相对 `_generated/`，因此 Bun 安装目录的稳定化逻辑继续有效。
 */
/**
 * 组件 manifest 的存放位置： convex 项目根目录的隐藏目录
 * `node_modules/.vultro/`（与 wrangler 配置等构建期产物放在一起），
 * 不进 `convex/_generated/`，保持与 Convex 官方一致的生成文件清单。
 */
export function componentsManifestPath(convexDir: string): string {
  return resolve(
    convexDir,
    "..",
    "node_modules",
    ".vultro",
    "components.manifest.json",
  );
}

export function renderComponentsManifest(
  project: Pick<ConvexProject, "components" | "convexDir">,
): string {
  const generatedDir = join(project.convexDir, "_generated");
  const relativePath = (filePath: string): string =>
    relative(generatedDir, filePath).split(sep).join("/");

  interface ManifestEntry {
    componentPath: string;
    parentPath: string;
    name: string;
    schemaPath?: string;
    schemaExportName: "default" | "schema";
    modules: Array<{ name: string; filePath: string }>;
  }

  const entries: ManifestEntry[] = [];
  const visit = (component: ProjectComponent, parentPath: string): void => {
    const componentPath = parentPath
      ? `${parentPath}/${component.name}`
      : component.name;
    entries.push({
      componentPath,
      parentPath,
      name: component.name,
      schemaPath: component.schemaPath ? relativePath(component.schemaPath) : undefined,
      schemaExportName: component.schemaExportName ?? "default",
      modules: component.modules.map((module) => ({
        name: module.name,
        filePath: relativePath(module.filePath),
      })),
    });
    for (const child of component.children) visit(child, componentPath);
  };
  for (const component of project.components) visit(component, "");

  entries.sort((left, right) => {
    const depth = (path: string) => path.split("/").length;
    return (
      depth(left.componentPath) - depth(right.componentPath) ||
      left.componentPath.localeCompare(right.componentPath)
    );
  });

  return `${JSON.stringify({ entries }, null, 2)}\n`;
}

/**
 * 生成 api.d.ts。
 *
 * 默认（inference）模式使用官方 `ApiFromModules`，让 TypeScript 从函数模块
 * 推导参数和返回值；`--static-api` 模式生成显式的模块树，避免在大型项目里
 * 让 `ApiFromModules` 对全部模块做一次深层映射。
 */
/** 完整的 components 类型表达式（与 api.js 的静态引用树一致）。 */
function renderComponentsDts(components: ProjectComponent[]): string {
  if (components.length === 0) return "{}";
  const entries = components
    .map(
      (component) =>
        `  ${JSON.stringify(component.name)}: ${renderRefNodeDts(
          buildComponentRefTree(component),
          "  ",
        )};`,
    )
    .join("\n");
  return `{\n${entries}\n}`;
}

export function renderApiDts(
  modules: ConvexModule[],
  staticApi: boolean,
  components: ProjectComponent[] = [],
): string {
  const imports = moduleImports(modules);
  const importLines = imports
    .map(
      ({ module, variable }) =>
        `import type * as ${variable} from "../${module.name}.js";`,
    )
    .join("\n");

  if (!staticApi) {
    const entries = imports
      .map(
        ({ module, variable }) =>
          `  ${JSON.stringify(module.name)}: ${moduleTypeExpression(
            module,
            variable,
          )};`,
      )
      .join("\n");

    return `${GENERATED_HEADER}
/* vultro-codegen: inference-api */

import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";
${importLines ? `${importLines}\n` : ""}
declare const fullApi: ApiFromModules<{
${entries}
}>;

/** 公开函数引用。 */
export declare const api: FilterApi<typeof fullApi, FunctionReference<any, "public">>;

/** 内部函数引用。 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: ${renderComponentsDts(components)};
`;
  }

  const tree = buildApiTree(imports);
  const treeSource = renderApiTree(tree, 0).join("\n");

  return `${GENERATED_HEADER}
/* vultro-codegen: static-api */

import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";
${importLines ? `${importLines}\n` : ""}
/**
 * 把单个模块转换成 FunctionReference 树。
 *
 * 与全局 ApiFromModules 相比，这里每个模块只做一次转换，生成的类型树是
 * 静态的；模块数量很大时编辑器反馈更稳定。
 */
type ModuleApi<Module extends Record<string, object>> =
  ApiFromModules<{ module: Module }>["module"];

declare const fullApi: ${treeSource};

/** 公开函数引用。 */
export declare const api: FilterApi<typeof fullApi, FunctionReference<any, "public">>;

/** 内部函数引用。 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: ${renderComponentsDts(components)};
`;
}

/** api 树的节点：目录继续嵌套，叶子保存模块变量名。 */
type ApiTree = Map<string, ApiTree | string>;

/**
 * 只保留函数导出，构造模块的类型表达式。
 *
 * 用户模块可能同时导出普通常量 / helper；直接使用 `typeof module` 会让
 * `ApiFromModules` 的 `Record<string, object>` 约束失败，也会把非函数导出
 * 带进 API 树。`Pick` 让生成结果只包含真正的函数。
 */
function moduleTypeExpression(module: ConvexModule, variable: string): string {
  const names = module.functions
    .map((fn) => fn.name)
    .sort()
    .map((name) => JSON.stringify(name))
    .join(" | ");
  return `Pick<typeof ${variable}, ${names}>`;
}

/** 把 `admin/users` 这样的模块路径转换成嵌套树。 */
function buildApiTree(imports: ModuleImport[]): ApiTree {
  const root: ApiTree = new Map();

  for (const { module, variable } of imports) {
    const segments = module.name.split("/");
    let node = root;

    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index]!;
      const isLeaf = index === segments.length - 1;

      if (isLeaf) {
        const existing = node.get(segment);
        if (existing instanceof Map) {
          throw new Error(
            `模块路径冲突：${module.name} 既是文件又是目录。请重命名其中一个模块。`,
          );
        }
        node.set(segment, `ModuleApi<${moduleTypeExpression(module, variable)}>`);
        break;
      }

      const existing = node.get(segment);
      if (typeof existing === "string") {
        throw new Error(`模块路径冲突：${module.name} 与另一个模块的文件/目录名重复。`);
      }
      if (existing === undefined) {
        const child: ApiTree = new Map();
        node.set(segment, child);
        node = child;
      } else {
        node = existing;
      }
    }
  }

  return root;
}

/** 递归渲染 api 树。 */
function renderApiTree(tree: ApiTree, depth: number): string[] {
  const indent = "  ".repeat(depth);
  const lines = ["{"];

  for (const [key, value] of tree) {
    if (value instanceof Map) {
      const child = renderApiTree(value, depth + 1);
      lines.push(`${indent}  ${propertyKey(key)}: ${child[0]}`);
      lines.push(...child.slice(1, -1));
      // child 的最后一个元素已经带有 depth+1 的缩进，只需要补分号。
      lines.push(`${child[child.length - 1]};`);
    } else {
      // value 是模块变量名；函数列表由 buildApiTree 写入叶子节点。
      lines.push(`${indent}  ${propertyKey(key)}: ${value};`);
    }
  }

  lines.push(`${indent}}`);
  return lines;
}

/**
 * 生成 dataModel.d.ts。
 *
 * - inference 模式从 schema 推导，类型最准确；
 * - static 模式把表、字段、索引直接写进声明文件，避免深层条件类型。
 */
export function renderDataModelDts(
  schema: SchemaInfo,
  staticDataModel: boolean,
  schemaExportName: "default" | "schema" = "default",
): string {
  if (!staticDataModel) {
    const schemaImport =
      schemaExportName === "schema"
        ? 'import type { schema } from "../schema.js";'
        : 'import type schema from "../schema.js";';

    return `${GENERATED_HEADER}
/* vultro-codegen: inference-data-model */

import type {
  DataModelFromSchemaDefinition,
  DocumentByName,
  TableNamesInDataModel,
  SystemTableNames,
} from "convex/server";
import type { GenericId } from "convex/values";
${schemaImport}

/** 由 schema 推导出的 DataModel。 */
export type DataModel = DataModelFromSchemaDefinition<typeof schema>;

/** 所有业务表名。 */
export type TableNames = TableNamesInDataModel<DataModel>;

/** 某个表的文档类型（含 _id / _creationTime）。 */
export type Doc<TableName extends TableNames> = DocumentByName<DataModel, TableName>;

/** 某个表（或系统表）的 ID 类型。 */
export type Id<TableName extends TableNames | SystemTableNames> = GenericId<TableName>;
`;
  }

  const tables = schema.order
    .map((name) => schema.tables.get(name))
    .filter((table): table is TableInfo => table !== undefined)
    .map(renderStaticTable)
    .join("\n");

  return `${GENERATED_HEADER}
/* vultro-codegen: static-data-model */

import type { SystemTableNames } from "convex/server";
import type { GenericId } from "convex/values";

/**
 * 从 schema 静态生成的 DataModel。
 *
 * 结构与官方 DataModelFromSchemaDefinition 保持一致：
 * document / fieldPaths / indexes / searchIndexes / vectorIndexes。
 */
export type DataModel = {
${tables}
};

/** 所有业务表名。 */
export type TableNames = keyof DataModel & string;

/** 某个表的文档类型（含 _id / _creationTime）。 */
export type Doc<TableName extends TableNames> = DataModel[TableName]["document"];

/** 某个表（或系统表）的 ID 类型。 */
export type Id<TableName extends TableNames | SystemTableNames> = GenericId<TableName>;
`;
}

/** 渲染单张表的 DataModel 片段。 */
function renderStaticTable(table: TableInfo): string {
  const validator = table.validator as RawValidator | undefined;
  const fields = validator?.kind === "object" ? (validator.fields ?? {}) : undefined;

  const documentFields = [
    `      _id: GenericId<${JSON.stringify(table.name)}>;`,
    "      _creationTime: number;",
  ];

  if (fields) {
    for (const [name, field] of Object.entries(fields)) {
      const optional = field.isOptional === "optional" ? "?" : "";
      documentFields.push(
        `      ${propertyKey(name)}${optional}: ${validatorToTs(field)};`,
      );
    }
  }

  const fieldPaths = new Set<string>(["_id", "_creationTime"]);
  if (validator) collectFieldPaths(validator, "", fieldPaths);

  // 系统字段始终排在最前面，其余字段按字母序，保证生成结果稳定。
  const orderedFieldPaths = [
    "_id",
    "_creationTime",
    ...[...fieldPaths]
      .filter((path) => path !== "_id" && path !== "_creationTime")
      .sort(),
  ];

  const indexLines = [...table.indexes.values()]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map(
      (index) =>
        `      ${propertyKey(index.name)}: [${index.fields
          .map((field) => JSON.stringify(field))
          .join(", ")}];`,
    );

  return `  ${propertyKey(table.name)}: {
    document: {
${documentFields.join("\n")}
    };
    fieldPaths: ${orderedFieldPaths.map((path) => JSON.stringify(path)).join(" | ")};
    indexes: {
${indexLines.join("\n")}
    };
    searchIndexes: {};
    vectorIndexes: {};
  };`;
}

/** 原始 validator 的运行时形状（只声明 codegen 用到的字段）。 */
interface RawValidator {
  kind?: string;
  isOptional?: "optional" | "required";
  fields?: Record<string, RawValidator>;
  element?: RawValidator;
  members?: RawValidator[];
  key?: RawValidator;
  value?: unknown;
  tableName?: string;
}

/**
 * 把 Convex validator 转成 TypeScript 类型表达式。
 *
 * 该函数只用于 `--static-data-model`；默认模式仍然让 TypeScript 从
 * schema 推导，避免我们自己维护一套不完整的类型映射。
 */
export function validatorToTs(validator: RawValidator): string {
  switch (validator.kind) {
    case "string":
      return "string";
    case "float64":
      return "number";
    case "int64":
    case "commitTs":
      return "bigint";
    case "boolean":
      return "boolean";
    case "bytes":
      return "ArrayBuffer";
    case "null":
      return "null";
    case "any":
      return "any";
    case "function":
      return "unknown";
    case "id":
      return `GenericId<${JSON.stringify(validator.tableName ?? "string")}>`;
    case "literal":
      return JSON.stringify(validator.value) ?? "never";
    case "array":
      return validator.element
        ? `Array<${validatorToTs(validator.element)}>`
        : "unknown[]";
    case "object": {
      const fields = Object.entries(validator.fields ?? {}).map(([name, field]) => {
        const optional = field.isOptional === "optional" ? "?" : "";
        return `${propertyKey(name)}${optional}: ${validatorToTs(field)}`;
      });
      return fields.length === 0 ? "{}" : `{ ${fields.join("; ")} }`;
    }
    case "record":
      return validator.key && validator.value
        ? `Record<${validatorToTs(validator.key)}, ${validatorToTs(
            validator.value as RawValidator,
          )}>`
        : "Record<string, unknown>";
    case "union":
      return (validator.members ?? []).length === 0
        ? "never"
        : (validator.members ?? []).map(validatorToTs).join(" | ");
    default:
      return "unknown";
  }
}

/**
 * 收集字段路径。
 *
 * 与 Convex 的 `fieldPaths` 行为一致：对象字段会递归展开，但数组元素内部
 * 的字段不会出现在路径里（数组只暴露数组本身作为一个路径）。
 */
function collectFieldPaths(
  validator: RawValidator,
  prefix: string,
  output: Set<string>,
): void {
  if (validator.kind === "object") {
    for (const [name, field] of Object.entries(validator.fields ?? {})) {
      const path = prefix ? `${prefix}.${name}` : name;
      output.add(path);
      if (field.kind === "object") collectFieldPaths(field, path, output);
    }
    return;
  }

  if (validator.kind === "union") {
    for (const member of validator.members ?? []) {
      collectFieldPaths(member, prefix, output);
    }
  }
}

/**
 * 返回文档可用的字段路径（含 `_id` / `_creationTime`）。
 *
 * check 用它验证索引字段是否真实存在，避免用户写出
 * `.index("by_name", ["nmae"])` 这种拼写错误。
 */
export function documentFieldPaths(validator: unknown): Set<string> {
  const paths = new Set<string>(["_id", "_creationTime"]);
  if (validator) collectFieldPaths(validator as RawValidator, "", paths);
  return paths;
}

/** 生成对象字面量里的属性名；保留合法标识符，其余加引号。 */
function propertyKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

/** 生成全部生成文件。 */
export function renderGeneratedFiles(
  project: Pick<
    ConvexProject,
    "schema" | "modules" | "schemaExportName" | "components" | "convexDir"
  >,
  options: { staticApi: boolean; staticDataModel: boolean },
): GeneratedFile[] {
  return [
    { fileName: "server.js", content: renderServerJs() },
    { fileName: "server.d.ts", content: renderServerDts() },
    { fileName: "api.js", content: renderApiJs(project.components) },
    {
      fileName: "api.d.ts",
      content: renderApiDts(project.modules, options.staticApi, project.components),
    },
    {
      fileName: "dataModel.d.ts",
      content: renderDataModelDts(
        project.schema,
        options.staticDataModel,
        project.schemaExportName ?? "default",
      ),
    },
  ];
}
