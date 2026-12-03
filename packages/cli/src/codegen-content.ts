import { join, relative, sep } from "node:path";
import type { SchemaInfo, TableInfo } from "@vultro/core";
import type { ConvexModule, ConvexProject, ProjectComponent } from "./project.ts";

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

/** 生成 api.js：运行时使用官方 anyApi 代理。 */
export function renderApiJs(components: ProjectComponent[] = []): string {
  const entries = components
    .map(
      (component) =>
        `  ${JSON.stringify(component.name)}: createComponentApi(${JSON.stringify(
          component.path,
        )}),`,
    )
    .join("\n");
  return `${GENERATED_HEADER}
import { anyApi } from "convex/server";

/**
 * 运行时函数引用代理。
 *
 * anyApi 与 Convex 客户端的 getFunctionName() 完全兼容，因此
 * api.messages.send 可以直接传给 ConvexHttpClient / ConvexClient。
 */
export const api = anyApi;
export const internal = anyApi;

/**
 * 组件函数引用代理。
 *
 * 复用 Convex 官方的 "toReferencePath" 约定：
 * components.workflow.workflow.create 会生成
 * "_reference/childComponent/workflow/workflow/create"，运行时据此把调用
 * 转发到对应组件的函数注册表。
 */
function createComponentApi(componentPath, pathParts = []) {
  return new Proxy(
    {},
    {
      get(_, prop) {
        if (typeof prop === "string") {
          return createComponentApi(componentPath, [...pathParts, prop]);
        }
        if (prop === Symbol.for("toReferencePath")) {
          return (
            \`_reference/childComponent/\${componentPath}\` +
            pathParts.map((part) => \`/\${part}\`).join("")
          );
        }
        if (prop === Symbol.toStringTag) return "FunctionReference";
        return undefined;
      },
    },
  );
}

export const components = {
${entries}
};
`;
}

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
 * 生成 components.ts：把 `convex.config.ts` 中 mount 的组件转成运行时注册。
 *
 * 运行时不需要 Convex 的构建期 metadata；这里直接 import 组件的 schema 和
 * 函数模块，导出 `createRuntime({ components })` 需要的对象。
 */
export function renderComponentsTs(
  components: ProjectComponent[],
  convexDir: string,
): string {
  if (components.length === 0) {
    return `${GENERATED_HEADER}
/* vultro-codegen: components */

export const components = {};
`;
  }

  const generatedDir = join(convexDir, "_generated");
  const imports: string[] = [];
  let importIndex = 0;
  const importPath = (filePath: string): string => {
    let relativePath = relative(generatedDir, filePath).split(sep).join("/");
    relativePath = relativePath.replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, "");
    return relativePath.startsWith(".") ? relativePath : `./${relativePath}`;
  };

  /**
   * 递归渲染一个组件条目。
   *
   * `depth` 控制缩进，`importIndex` 保证每个 schema / 模块的 import 变量名
   * 唯一；嵌套组件通过 `components: { ... }` 继续递归。
   */
  const renderEntry = (component: ProjectComponent, depth: number): string => {
    const pad = "  ".repeat(depth);
    const schemaVar = `__component_${importIndex}_schema`;
    importIndex += 1;
    if (component.schemaPath) {
      imports.push(
        `import * as ${schemaVar} from ${JSON.stringify(importPath(component.schemaPath))};`,
      );
    } else {
      imports.push(`const ${schemaVar}: undefined = undefined;`);
    }

    const moduleVars: string[] = [];
    for (const module of component.modules) {
      const moduleVar = `__component_${importIndex}_module_${moduleVars.length}`;
      imports.push(
        `import * as ${moduleVar} from ${JSON.stringify(importPath(module.filePath))};`,
      );
      moduleVars.push(`${JSON.stringify(module.name)}: ${moduleVar}`);
    }

    const schemaExpression = component.schemaPath
      ? `${schemaVar}.${component.schemaExportName ?? "default"}`
      : "undefined";
    const lines = [
      `${pad}${JSON.stringify(component.name)}: {`,
      `${pad}  schema: ${schemaExpression},`,
      `${pad}  modules: { ${moduleVars.join(", ")} },`,
    ];
    if (component.children.length > 0) {
      lines.push(`${pad}  components: {`);
      for (const child of component.children) {
        lines.push(renderEntry(child, depth + 2));
      }
      lines.push(`${pad}  },`);
    }
    lines.push(`${pad}},`);
    return lines.join("\n");
  };

  const entries = components.map((component) => renderEntry(component, 1));

  return `${GENERATED_HEADER}
/* vultro-codegen: components */

${imports.join("\n")}

export const components = {
${entries.join("\n")}
};
`;
}

/**
 * 生成 api.d.ts。
 *
 * 默认（inference）模式使用官方 `ApiFromModules`，让 TypeScript 从函数模块
 * 推导参数和返回值；`--static-api` 模式生成显式的模块树，避免在大型项目里
 * 让 `ApiFromModules` 对全部模块做一次深层映射。
 */
export function renderApiDts(modules: ConvexModule[], staticApi: boolean): string {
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

export declare const components: Record<string, any>;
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

export declare const components: Record<string, any>;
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
      content: renderApiDts(project.modules, options.staticApi),
    },
    {
      fileName: "dataModel.d.ts",
      content: renderDataModelDts(
        project.schema,
        options.staticDataModel,
        project.schemaExportName ?? "default",
      ),
    },
    {
      fileName: "components.ts",
      content: renderComponentsTs(project.components, project.convexDir),
    },
  ];
}
