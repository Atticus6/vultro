import type { Runtime } from "./runtime.ts";
import { internalMutation, internalQuery } from "./functions.ts";
import {
  compareValues,
  convexToJson,
  jsonToConvex,
  v,
  type AnyValidator,
} from "./values.ts";
import { decodeDocumentId } from "./id-codec.ts";
import { listComponentInfo } from "./components.ts";
import { executeCustomQuery } from "./custom-query.ts";
import { validatorMeta } from "./schema-values.ts";

/**
 * ============================================================================
 * Convex 自托管 dashboard 的 `_system/frontend/*` 兼容层
 * ============================================================================
 *
 * 官方 dashboard（dashboard-embedded.convex.dev / dashboard-self-hosted）不是
 * 走自定义 HTTP API，而是通过 Convex 客户端查询一组系统 UDF。这里把其中
 * 与 Vultro 已有能力对应的部分实现出来：
 *
 * - 模块 / 函数：modules:listForAllComponents、modules:argsValidator
 * - schema：getSchemas、getTableMapping、indexes
 * - 数据：paginatedTableDocuments、getById、listById、addDocument、
 *   patchDocumentsFields、replaceDocument、deleteDocuments、clearTablePage、
 *   tableSize
 * - 部署信息：backendState、deploymentState、getVersion
 * - 文件：fileStorageV2.numFiles / fileMetadata
 *
 * 这些函数都是 internal，只有带 `Authorization: Convex <admin key>` 的
 * dashboard 请求（或本机 Admin WebSocket 连接）可以调用，普通客户端仍然
 * 只能访问用户自己的 public 函数。
 *
 * 未实现的托管平台能力（组件市场、部署快照、集成配置等）返回空数据，
 * 让官方 dashboard 至少可以打开并浏览数据，而不是直接报错。
 */

type SystemContext = any;

/**
 * 系统 UDF 直接接收官方 dashboard 传来的参数对象（结构随页面变化），
 * 因此把 argsValidator 设为 `v.any()`，避免因为多一个 componentId 就拒绝请求。
 * 真正的权限控制由 `isSystem` + Admin 请求完成。
 */
function systemQuery(definition: any): any {
  const fn = internalQuery(definition);
  (fn as { argsValidator?: unknown }).argsValidator = v.any();
  return fn;
}

function systemMutation(definition: any): any {
  const fn = internalMutation(definition);
  (fn as { argsValidator?: unknown }).argsValidator = v.any();
  return fn;
}

function udfTypeOf(kind: string): string {
  if (kind === "query") return "Query";
  if (kind === "mutation") return "Mutation";
  if (kind === "action") return "Action";
  return "HttpAction";
}

export function validatorJson(validator: AnyValidator | undefined): unknown {
  if (!validator) return { type: "any" };
  switch (validator.kind) {
    case "string":
      return { type: "string" };
    case "float64":
      return { type: "number" };
    case "int64":
      return { type: "bigint" };
    case "boolean":
      return { type: "boolean" };
    case "bytes":
      return { type: "bytes" };
    case "null":
      return { type: "null" };
    case "any":
      return { type: "any" };
    case "id":
      return { type: "id", tableName: validator.tableName ?? "" };
    case "literal":
      return { type: "literal", value: validator.literalValue };
    case "array":
      return { type: "array", value: validatorJson(validator.element) };
    case "record":
      return {
        type: "record",
        keys: validatorJson(validator.key),
        values: validatorJson(validator.value),
      };
    case "union":
      return { type: "union", value: (validator.members ?? []).map(validatorJson) };
    case "object":
      return {
        type: "object",
        value: Object.fromEntries(
          Object.entries(validator.fields ?? {}).map(([name, field]) => {
            // 字段描述是 Vultro 扩展（类似 PostgreSQL COMMENT），放在
            // field 条目上而不是 validator JSON 内部，dashboard 直接读取。
            const meta = validatorMeta(field);
            return [
              name,
              {
                fieldType: validatorJson(field),
                optional: field.isOptional === "optional",
                ...(meta
                  ? {
                      title: meta.title,
                      ...(meta.description ? { description: meta.description } : {}),
                    }
                  : {}),
              },
            ];
          }),
        ),
      };
    default:
      return { type: "any" };
  }
}

/**
 * 把 Convex validator 转成官方 dashboard `/api/shapes2` 的 Shape。
 *
 * dashboard 用 zod 对响应做严格校验（`z.discriminatedUnion("type", ...)`），
 * 任何字段缺失都会让整份 schema 解析失败、页面显示
 * “Couldn't load the schema.”。因此这里必须逐字匹配官方 Shape：
 *
 * - `Float64` 必须带 `float64Range`（`{ hasSpecialValues?: boolean }`）；
 * - `Record` 的 `valueShape` 是 `{ optional, shape }` 而不是裸 Shape；
 * - 不认识的 validator 退化成 `Unknown`，dashboard 会显示 `v.any()`。
 *
 * dashboard 的 Data / Schema 页用这个结构生成 “Generated schema” 和建议的
 * `defineTable()` 代码。缺失的 `_id`、`_creationTime` 由 `shapesJson` 补齐，
 * 这样 `displaySchemaFromShapes` 过滤后能得到正确的字段列表。
 */
function validatorToShape(validator: AnyValidator | undefined): unknown {
  if (!validator) return { type: "Unknown" };
  switch (validator.kind) {
    case "null":
      return { type: "Null" };
    case "float64":
    case "number":
      // 官方 Shape 的 Float64 变体把 float64Range 声明为必填字段；
      // 省略它会让 dashboard 的 zod 校验直接失败。
      return { type: "Float64", float64Range: {} };
    case "int64":
      return { type: "Int64" };
    case "boolean":
      return { type: "Boolean" };
    case "string":
      return { type: "String" };
    case "bytes":
      return { type: "Bytes" };
    case "id":
      return { type: "Id", tableName: validator.tableName ?? "" };
    case "array":
      return { type: "Array", shape: validatorToShape(validator.element) };
    case "record":
      return {
        type: "Record",
        keyShape: validatorToShape(validator.key),
        valueShape: {
          shape: validatorToShape(validator.value),
          optional: validator.value?.isOptional === "optional",
        },
      };
    case "union":
      return {
        type: "Union",
        shapes: (validator.members ?? []).map(validatorToShape),
      };
    case "object":
      return {
        type: "Object",
        fields: Object.entries(validator.fields ?? {}).map(([fieldName, field]) => ({
          fieldName,
          optional: field.isOptional === "optional",
          shape: validatorToShape(field),
        })),
      };
    // literal / function / commitTs 等没有对应的 Shape 变体；用 Unknown
    // 让 dashboard 回退成 `v.any()`，不要在展示层崩溃。
    default:
      return { type: "Unknown" };
  }
}

/**
 * 生成 `/api/shapes2` 的响应：表名 -> 文档 Shape。
 *
 * 组件 Runtime 的 schema 使用组件本地表名（例如 `items`），因此调用方
 * 只需要传入目标 Runtime，不需要自己处理 `<component>/<table>` 前缀。
 */
export function shapesJson(runtime: Runtime): Record<string, unknown> {
  const shapes: Record<string, unknown> = {};
  for (const table of runtime.schema.tables.values()) {
    const documentShape = validatorToShape(table.validator);
    const systemFields =
      documentShape && (documentShape as { type?: string }).type === "Object"
        ? [
            {
              fieldName: "_id",
              optional: false,
              shape: { type: "Id", tableName: table.name },
            },
            {
              fieldName: "_creationTime",
              optional: false,
              // 与 validatorToShape 保持一致：Float64 必须带 float64Range。
              shape: { type: "Float64", float64Range: {} },
            },
          ]
        : [];
    shapes[table.name] =
      systemFields.length > 0
        ? {
            ...(documentShape as Record<string, unknown>),
            fields: [
              ...((documentShape as { fields: unknown[] }).fields ?? []),
              ...systemFields,
            ],
          }
        : documentShape;
  }
  return shapes;
}

/** 把 Vultro schema 映射成 dashboard 期望的 SchemaJson。 */
function schemaJson(runtime: Runtime) {
  return {
    schemaValidation: true,
    tables: [...runtime.schema.tables.values()].map((table) => ({
      tableName: table.name,
      documentType: validatorJson(table.validator),
      indexes: [...table.indexes.values()]
        .filter((index) => !index.virtual)
        .map((index) => ({
          indexDescriptor: index.name,
          fields: index.fields,
        })),
      // 官方 dashboard 的 Schema 图按 `searchIndexes` / `vectorIndexes`
      // 画出搜索索引与向量索引节点；之前固定返回空数组会让官方兼容层
      // 丢掉这两类索引，属于与 Convex 云端行为不一致的隐藏差异。
      searchIndexes: [...(table.searchIndexes?.values() ?? [])].map((index) => ({
        indexDescriptor: index.name,
        searchField: index.searchField,
        filterFields: index.filterFields,
      })),
      vectorIndexes: [...(table.vectorIndexes?.values() ?? [])].map((index) => ({
        indexDescriptor: index.name,
        vectorField: index.vectorField,
        dimensions: index.dimensions,
        filterFields: index.filterFields,
      })),
    })),
  };
}

function tableNames(runtime: Runtime): string[] {
  return [...runtime.schema.tables.keys()];
}

/**
 * 把文档字段的运行时值映射成 dashboard “is type” 过滤器里的类型名。
 *
 * 官方 dashboard 暴露的类型集合是 string / boolean / number / bigint /
 * null / object / array / id / bytes / unset。Vultro 存储层把 Convex 的
 * Id 与普通字符串都保存为 string，因此只能靠字段名区分：`_id` 视为 id。
 * 其余类型按 JS 运行时值判断，保持和官方过滤结果一致。
 */
function dashboardValueType(value: unknown, field: string): string {
  if (value === undefined) return "unset";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return "bytes";
  if (typeof value === "bigint") return "bigint";
  if (typeof value === "string") return field === "_id" ? "id" : "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "object";
}

function cloneDoc<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * 去掉文档里的系统字段（`_id` / `_creationTime`）。
 *
 * 官方 dashboard 的「编辑文档」面板会把整条文档原样回传（包含 `_id` 与
 * `_creationTime`），而数据库的 `insert / patch / replace` 都禁止写入系统
 * 字段。这里统一剔除，保留数据库对 ID 与创建时间的唯一控制权。
 *
 * 注意：`replace` 仍会保留原有 `_creationTime`，所以剔除后语义与 Convex
 * dashboard 一致——编辑内容不会改变文档身份。
 */
function stripSystemFields(document: unknown): Record<string, unknown> {
  if (!document || typeof document !== "object" || Array.isArray(document)) return {};
  const {
    _id: _ignoredId,
    _creationTime: _ignoredCreationTime,
    ...rest
  } = document as Record<string, unknown>;
  return rest;
}

function compareDocs(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  field: string,
): number {
  return compareValues(a[field], b[field]);
}

/**
 * 创建系统模块映射。
 *
 * 使用 `internalQuery` / `internalMutation`，因此 `isSystem` 为 true；
 * Runtime 只会在 dashboard 管理请求里放行它们。
 */
export function createSystemModules(getRuntime: () => Runtime): Record<string, unknown> {
  const runtime = () => getRuntime();

  return {
    "_system/frontend/modules": {
      listForAllComponents: systemQuery({
        args: {},
        handler: () => {
          const modules = new Map<
            string,
            Array<{ name: string; udfType: string; visibility: { kind: string } }>
          >();
          for (const fn of runtime().registry.list()) {
            if (fn.isSystem) continue;
            const functions = modules.get(fn.module) ?? [];
            functions.push({
              name: fn.exportName,
              udfType: udfTypeOf(fn.kind),
              visibility: { kind: fn.isPublic ? "public" : "internal" },
            });
            modules.set(fn.module, functions);
          }
          const list: Array<[string, unknown]> = [...modules.entries()].map(
            ([module, functions]) => [
              `${module}.js`,
              { functions, sourcePackageId: "vultro" },
            ],
          );
          const cronSpecs = runtime().listCrons();
          if (cronSpecs.length > 0) {
            list.push([
              "crons.js",
              {
                functions: [],
                sourcePackageId: "vultro",
                cronSpecs: cronSpecs.map((cron) => [
                  cron.name,
                  {
                    udfPath: cron.path,
                    udfArgs: new TextEncoder().encode(
                      JSON.stringify([convexToJson(cron.args)]),
                    ).buffer,
                    cronSchedule: cronScheduleJson(cron.schedule),
                  },
                ]),
              },
            ]);
          }
          const buildComponentList = (component: Runtime): Array<[string, unknown]> => {
            const componentModules = new Map<string, unknown[]>();
            for (const fn of component.registry.list()) {
              if (fn.isSystem) continue;
              const functions = componentModules.get(fn.module) ?? [];
              functions.push({
                name: fn.exportName,
                udfType: udfTypeOf(fn.kind),
                visibility: { kind: fn.isPublic ? "public" : "internal" },
              });
              componentModules.set(fn.module, functions);
            }
            const componentList: Array<[string, unknown]> = [
              ...componentModules.entries(),
            ].map(([module, functions]) => [
              `${module}.js`,
              { functions, sourcePackageId: "vultro" },
            ]);
            const componentCrons = component.crons.list();
            if (componentCrons.length > 0) {
              componentList.push([
                "crons.js",
                {
                  functions: [],
                  sourcePackageId: "vultro",
                  cronSpecs: componentCrons.map((cron) => [
                    cron.name,
                    {
                      udfPath: cron.path,
                      udfArgs: new TextEncoder().encode(
                        JSON.stringify([convexToJson(cron.args)]),
                      ).buffer,
                      cronSchedule: cronScheduleJson(cron.schedule),
                    },
                  ]),
                },
              ]);
            }
            return componentList;
          };

          const result: Array<[string | null, unknown]> = [[null, list]];
          const walk = (owner: Runtime, prefix: string): void => {
            for (const [name, component] of owner.components) {
              const path = prefix ? `${prefix}.${name}` : name;
              result.push([path, buildComponentList(component)]);
              walk(component, path);
            }
          };
          walk(runtime(), "");
          return result;
        },
      }),
      list: systemQuery({
        args: {},
        handler: () =>
          runtime()
            .registry.list()
            .filter((fn) => !fn.isSystem).length,
      }),
      argsValidator: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: { function?: string }) => {
          if (!args?.function) return null;
          const fn = runtime().registry.get(args.function);
          return fn ? JSON.stringify(validatorJson(fn.argsValidator)) : null;
        },
      }),
    },

    "_system/frontend/getSchemas": {
      default: systemQuery({
        args: {},
        handler: () => ({ active: JSON.stringify(schemaJson(runtime())) }),
      }),
      schemaValidationProgress: systemQuery({
        args: {},
        handler: () => null,
      }),
    },

    "_system/frontend/getTableMapping": {
      default: systemQuery({
        args: {},
        handler: () => {
          const mapping: Record<string, string> = {};
          for (const table of runtime().schema.tables.values()) {
            mapping[String(table.number)] = table.name;
          }
          return mapping;
        },
      }),
    },

    "_system/frontend/indexes": {
      default: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: { tableName?: string }) => {
          if (!args?.tableName) return undefined;
          const table = runtime().schema.tables.get(args.tableName);
          if (!table) return undefined;
          return [...table.indexes.values()]
            .filter((index) => !index.virtual)
            .map((index) => ({
              name: index.name,
              staged: false,
              fields: index.fields,
              backfill: { state: "done" },
            }));
        },
      }),
      backfilling: systemQuery({ args: {}, handler: () => [] }),
    },

    "_system/frontend/tableSize": {
      default: systemQuery({
        args: {},
        handler: async (_ctx: SystemContext, args: { tableName?: string }) =>
          args?.tableName ? await runtime().countDocumentsAsync(args.tableName) : 0,
      }),
      sizeOfAllTables: systemQuery({
        args: {},
        handler: async () => {
          let total = 0;
          for (const table of tableNames(runtime())) {
            total += await runtime().countDocumentsAsync(table);
          }
          return total;
        },
      }),
    },

    "_system/frontend/paginatedTableDocuments": {
      default: systemQuery({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const table = String(args?.table ?? "");
          if (!runtime().schema.tables.has(table)) {
            return { page: [], isDone: true, continueCursor: "" };
          }
          const opts = args?.paginationOpts ?? {};
          const numItems = Math.max(1, Math.min(Number(opts.numItems ?? 50), 200));
          const offset = Math.max(
            0,
            Number.parseInt(String(opts.cursor ?? "0"), 10) || 0,
          );
          let filters: any = null;
          if (typeof args?.filters === "string" && args.filters) {
            try {
              // 官方 dashboard 先把 JSON 编成 UTF-8 字节，再做 base64；直接
              // atob 会把多字节字符解成乱码。这里按同样的字节语义解码，
              // 保证中文 / emoji 过滤值也能正常工作。
              const binary = atob(args.filters);
              const bytes = new Uint8Array(binary.length);
              for (let index = 0; index < binary.length; index++) {
                bytes[index] = binary.charCodeAt(index);
              }
              filters = JSON.parse(new TextDecoder().decode(bytes));
            } catch {
              filters = null;
            }
          }
          const order = filters?.order === "asc" ? "asc" : "desc";
          // 官方 dashboard 的索引下拉不只是排序按钮：切到某个索引后，
          // 文档按该索引的字段顺序排序（字段值相同再按 `_creationTime`
          // 兜底），分页游标也基于这个顺序。这里在服务端对全表排序后
          // 再切片，避免只在当前页内重排造成跨页顺序不一致。
          const requestedIndex =
            typeof args?.index === "string" && args.index
              ? args.index
              : "by_creation_time";
          const tableInfo = runtime().schema.tables.get(table);
          const declaredFields =
            requestedIndex === "by_creation_time"
              ? ["_creationTime"]
              : requestedIndex === "by_id"
                ? ["_id"]
                : tableInfo?.indexes.get(requestedIndex)?.fields;
          const indexFields = declaredFields?.length ? declaredFields : ["_creationTime"];
          // 列头菜单的显式排序优先于索引；其余情况按索引字段排序。
          const requestedSortField =
            typeof args?.sortField === "string" && args.sortField
              ? args.sortField
              : undefined;
          const baseFields = requestedSortField ? [requestedSortField] : indexFields;
          // Convex 普通索引隐式按 `_creationTime` 追加排序；声明索引时
          // 即使字段里没有创建时间，也要用它保证同值文档的顺序稳定。
          const sortFields = baseFields.includes("_creationTime")
            ? baseFields
            : [...baseFields, "_creationTime"];
          let docs = await runtime().scanTableAsync(table);
          const clauses = Array.isArray(filters?.clauses) ? filters.clauses : [];
          for (const clause of clauses) {
            if (!clause || clause.enabled === false || !clause.field) continue;
            const op = clause.op ?? "eq";
            const raw = clause.value;
            const value = raw === undefined ? undefined : jsonToConvex(raw);
            docs = docs.filter((doc) => {
              const actual = (doc as Record<string, unknown>)[clause.field];
              if (op === "anyOf" && Array.isArray(value)) return value.includes(actual);
              if (op === "noneOf" && Array.isArray(value)) return !value.includes(actual);
              // 官方过滤器的数值 / 时间字段提供 “is between”，语义是闭区间：
              // 两个边界都包含，因此用 >= / <= 而不是 > / <。
              if (op === "between" && Array.isArray(value) && value.length >= 2) {
                return (
                  compareValues(actual, value[0]) >= 0 &&
                  compareValues(actual, value[1]) <= 0
                );
              }
              // “is type” / “is not type” 按运行时值的实际类型匹配；`_id`
              // 在 Convex 里是 Id 类型而不是普通字符串，需要单独标记。
              if (op === "type" || op === "notType") {
                const matches = dashboardValueType(actual, clause.field) === value;
                return op === "type" ? matches : !matches;
              }
              const compared = compareValues(actual, value);
              if (op === "eq") return compared === 0;
              if (op === "neq") return compared !== 0;
              if (op === "lt") return compared < 0;
              if (op === "lte") return compared <= 0;
              if (op === "gt") return compared > 0;
              if (op === "gte") return compared >= 0;
              if (op === "contains")
                return String(actual ?? "").includes(String(value ?? ""));
              return true;
            });
          }
          docs.sort((a, b) => {
            for (const field of sortFields) {
              const compared = compareDocs(a, b, field);
              if (compared !== 0) return order === "asc" ? compared : -compared;
            }
            return 0;
          });
          const page = docs.slice(offset, offset + numItems).map(cloneDoc);
          const next = offset + page.length;
          return {
            page,
            isDone: next >= docs.length,
            continueCursor: String(next),
          };
        },
      }),
    },

    "_system/frontend/runCustomQuery": {
      default: systemMutation({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          const source = typeof args?.source === "string" ? args.source : "";
          const schema = runtime().schema;
          return executeCustomQuery(
            source,
            {
              tableNames: [...schema.tables.keys()],
              indexFields: (table, index) => {
                const info = schema.tables.get(table);
                return info?.indexes.get(index)?.fields ?? null;
              },
              // systemComponentTarget 会把带 componentId 的调用转发到组件
              // Runtime，此时 ctx.db 已经指向组件自己的表。
              scan: async (table) => await ctx.db.query(table).collect(),
              get: async (id) => await ctx.db.get(id),
              search: async (table, index, field, term, filters) =>
                await ctx.db
                  .query(table)
                  .withSearchIndex(index, (builder: any) => {
                    builder.search(field, term);
                    for (const filter of filters) {
                      builder.eq(filter.field, jsonToConvex(filter.value));
                    }
                  })
                  .collect(),
              vectorSearch: (table, index, vector, limit, filters) =>
                runtime().vectorSearchForDashboard(table, index, vector, limit, filters),
              storageGet: (id) => runtime().storage.get(id),
              storageGetUrl: async (id) => runtime().storage.getUrl(id),
              storageGetMetadata: async (id) => runtime().storage.getMetadata(id),
            },
            args?.args ?? {},
          );
        },
      }),
    },

    "_system/frontend/paginatedScheduledJobs": {
      default: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: any) => {
          const opts = args?.paginationOpts ?? {};
          const numItems = Math.max(1, Math.min(Number(opts.numItems ?? 50), 200));
          const offset = Math.max(
            0,
            Number.parseInt(String(opts.cursor ?? "0"), 10) || 0,
          );
          const udfPath = typeof args?.udfPath === "string" ? args.udfPath : undefined;
          const componentId =
            typeof args?.componentId === "string" && args.componentId !== ""
              ? args.componentId
              : undefined;
          const all = runtime()
            .listAllScheduledJobs({ limit: 200, offset: 0 })
            .jobs.filter(
              (job) =>
                (job.state === "pending" || job.state === "running") &&
                (udfPath === undefined || job.path === udfPath) &&
                (componentId === undefined || job.component === componentId),
            );
          const page = all.slice(offset, offset + numItems).map((job) => ({
            _id: job.id,
            _creationTime: job.createdAt,
            udfPath: job.path,
            nextTs: BigInt(job.runAt) * 1_000_000n,
            completedTs: null,
            originalScheduledTs: BigInt(job.runAt) * 1_000_000n,
            udfArgs: new TextEncoder().encode(JSON.stringify([convexToJson(job.args)]))
              .buffer,
            argsId: null,
            component: "component" in job && job.component ? job.component : null,
            state:
              job.state === "running"
                ? { type: "inProgress", request_id: job.id, execution_id: job.id }
                : { type: "pending" },
            attempts: { systemErrors: 0n, occErrors: 0n },
          }));
          return {
            page,
            isDone: offset + page.length >= all.length,
            continueCursor: String(offset + page.length),
          };
        },
      }),
    },

    "_system/frontend/scheduler": {
      getArgs: systemQuery({
        args: {},
        handler: () => null,
      }),
      /** 立即取消一条等待中的调度任务。 */
      cancel: systemMutation({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const jobId = String(args?.jobId ?? "");
          if (!jobId) throw new Error("cancel requires jobId");
          await runtime().cancelRemoteJob(jobId);
          return { success: true };
        },
      }),
      /** 取消当前所有 pending / running 任务（dashboard 的 Cancel All）。 */
      cancelAll: systemMutation({
        args: {},
        handler: async () => {
          const jobs = runtime().listAllScheduledJobs({ limit: 10_000, offset: 0 }).jobs;
          let cancelled = 0;
          for (const job of jobs) {
            if (job.state !== "pending" && job.state !== "running") continue;
            await runtime().cancelRemoteJob(job.id);
            cancelled++;
          }
          return { cancelled };
        },
      }),
      /**
       * 从 dashboard 手动排一个 mutation / action。
       *
       * 和 `ctx.scheduler.runAt` 使用同一条 `scheduleRemoteJob` 路径，
       * 因此参数校验 / 函数类型的限制与业务代码完全一致。
       */
      schedule: systemMutation({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const path = String(args?.path ?? "");
          const runAt = Number(args?.runAt ?? 0);
          if (!path) throw new Error("schedule requires path");
          if (!Number.isFinite(runAt) || runAt <= 0) {
            throw new Error("schedule requires a positive runAt timestamp (ms)");
          }
          const kind =
            args?.kind === "mutation" || args?.kind === "action" ? args.kind : undefined;
          const jobId = await runtime().scheduleRemoteJob(
            path,
            args?.args ?? {},
            runAt,
            kind,
          );
          return { jobId };
        },
      }),
    },

    "_system/frontend/listCronJobs": {
      default: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: any) => {
          const componentId =
            typeof args?.componentId === "string" && args.componentId !== ""
              ? args.componentId
              : undefined;
          const crons = componentId
            ? (runtime().component(componentId)?.crons.list() ?? [])
            : runtime().listCrons();
          return crons.map((cron) => ({
            _id: cron.name,
            _creationTime: cron.lastRun ?? 0,
            name: cron.name,
            udfPath: cron.path,
            udfArgs: new TextEncoder().encode(JSON.stringify([convexToJson(cron.args)]))
              .buffer,
            cronSpec: {
              udfPath: cron.path,
              udfArgs: new TextEncoder().encode(JSON.stringify([convexToJson(cron.args)]))
                .buffer,
              cronSchedule: cronScheduleJson(cron.schedule),
            },
            prevTs: cron.lastRun ? BigInt(cron.lastRun) * 1_000_000n : null,
            nextTs: BigInt(cron.nextRun) * 1_000_000n,
            lastRun: cron.lastRun
              ? {
                  _id: `cron_run_${cron.name}`,
                  _creationTime: cron.lastRun,
                  name: cron.name,
                  ts: BigInt(cron.lastRun) * 1_000_000n,
                  udfPath: cron.path,
                  udfArgs: new Uint8Array().buffer,
                  status: cron.lastError
                    ? { type: "err", error: cron.lastError }
                    : { type: "success", result: null },
                  logLines: { logLines: [], isTruncated: false },
                  executionTime: 0,
                }
              : null,
            nextRun: {
              _id: `cron_next_${cron.name}`,
              _creationTime: 0,
              cronJobId: cron.name,
              prevTs: cron.lastRun ? BigInt(cron.lastRun) * 1_000_000n : null,
              nextTs: BigInt(cron.nextRun) * 1_000_000n,
              state: { type: "pending" },
            },
          }));
        },
      }),
    },

    "_system/frontend/listCronJobRuns": {
      default: systemQuery({ args: {}, handler: () => [] }),
    },

    "_system/frontend/paginatedDeploymentEvents": {
      default: systemQuery({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const opts = args?.paginationOpts ?? {};
          const filters = args?.filters ?? {};
          const numItems = Math.max(1, Math.min(Number(opts.numItems ?? 10), 200));
          const offset = Math.max(
            0,
            Number.parseInt(String(opts.cursor ?? "0"), 10) || 0,
          );
          const history = await runtime().listHistoryAsync({
            limit: numItems,
            offset,
            ...(typeof filters.minDate === "number" ? { minTime: filters.minDate } : {}),
            ...(typeof filters.maxDate === "number" ? { maxTime: filters.maxDate } : {}),
          });
          const page = history.entries.map((entry) => {
            const [component, table] = entry.tableName.includes("/")
              ? entry.tableName.split("/")
              : [null, entry.tableName];
            const action =
              entry.op === "insert"
                ? "add_documents"
                : entry.op === "delete"
                  ? "delete_documents"
                  : "update_documents";
            return {
              _id: `history_${entry.seq}`,
              _creationTime: entry.commitTs,
              action,
              member_id: null,
              metadata: {
                component_id: null,
                component,
                table,
                document_ids: [entry.docId],
              },
            };
          });
          return {
            page,
            isDone: offset + page.length >= history.total,
            continueCursor: String(offset + page.length),
          };
        },
      }),
    },

    "_system/frontend/getById": {
      default: systemQuery({
        args: {},
        handler: (ctx: SystemContext, args: { id?: string }) => {
          if (!args?.id) return null;
          try {
            return ctx.db.get(args.id);
          } catch {
            return null;
          }
        },
      }),
    },

    "_system/frontend/listById": {
      default: systemQuery({
        args: {},
        handler: async (ctx: SystemContext, args: { ids?: Array<{ id: string }> }) => {
          const ids = Array.isArray(args?.ids) ? args.ids : [];
          return Promise.all(ids.map((entry) => ctx.db.get(entry.id)));
        },
      }),
    },

    "_system/frontend/addDocument": {
      default: systemMutation({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          try {
            for (const document of args?.documents ?? []) {
              // dashboard 的 JSON 编辑器可能把 `_id` / `_creationTime` 一起回传；
              // 这两个字段由数据库管理，直接 insert 会被拒绝，因此先剔除。
              ctx.db.insert(args.table, stripSystemFields(document));
            }
            return { success: true };
          } catch (error) {
            throw new Error(error instanceof Error ? error.message : String(error));
          }
        },
      }),
    },

    "_system/frontend/patchDocumentsFields": {
      default: systemMutation({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          const ids: string[] = Array.isArray(args?.ids)
            ? args.ids
            : ((await ctx.db.query(args?.table).collect()) as Array<{ _id: string }>).map(
                (doc) => doc._id,
              );
          // 必须 await：D1 模式下 `patch` 返回 Promise，漏掉 await 会让写入
          // 在事务提交之后才执行，表现为「保存成功但数据没变」。
          for (const id of ids) {
            await ctx.db.patch(id, stripSystemFields(args?.fields ?? {}));
          }
          return { success: true };
        },
      }),
    },

    "_system/frontend/replaceDocument": {
      default: systemMutation({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          if (!args?.id) return { success: false, error: "Missing id" };
          // 编辑文档面板回传的是完整文档（含 `_id` / `_creationTime`），
          // 而 replace 要求用户字段；系统字段由数据库保留，这里剔除。
          await ctx.db.replace(args.id, stripSystemFields(args.document ?? {}));
          return { success: true };
        },
      }),
    },

    "_system/frontend/deleteDocuments": {
      default: systemMutation({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          for (const entry of args?.toDelete ?? []) {
            // 同 patch：D1 异步事务的 delete 必须 await 才会真正落库。
            await ctx.db.delete(entry.id);
          }
          return { success: true };
        },
      }),
    },

    "_system/frontend/clearTablePage": {
      default: systemMutation({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          const table = String(args?.tableName ?? "");
          if (!runtime().schema.tables.has(table)) {
            return { deleted: 0, hasMore: false, continueCursor: "" };
          }
          // `take` 在 D1 异步事务下返回 Promise；漏掉 await 会得到 `{}`，
          // 既无法遍历也无法删除（历史 bug：报 "docs is not iterable"）。
          const docs = await ctx.db.query(table).take(4000);
          for (const doc of docs) await ctx.db.delete(doc._id);
          return { deleted: docs.length, hasMore: false, continueCursor: "" };
        },
      }),
    },

    "_system/frontend/listTableScan": {
      default: systemQuery({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const table = runtime().schema.tables.get(String(args?.table ?? ""));
          if (!table) return [];
          const limit = Math.max(1, Math.min(Number(args?.limit ?? 100), 1000));
          return (await runtime().scanTableAsync(String(args?.table ?? "")))
            .slice()
            .sort(
              (a, b) => b._creationTime - a._creationTime || b._id.localeCompare(a._id),
            )
            .slice(0, limit)
            .map(cloneDoc);
        },
      }),
    },

    "_system/frontend/createTable": {
      default: systemMutation({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const table = String(args?.table ?? "");
          if (!table) throw new Error("createTable requires a table name");
          await runtime().createTable(table);
          return null;
        },
      }),
    },

    "_system/frontend/convexCloudUrl": {
      default: systemQuery({
        args: {},
        handler: () => runtime().deploymentUrl ?? "",
      }),
    },

    "_system/frontend/convexSiteUrl": {
      default: systemQuery({
        args: {},
        handler: () => runtime().deploymentUrl ?? "",
      }),
    },

    "_system/frontend/deploymentEvents": {
      lastPushEvent: systemQuery({ args: {}, handler: () => null }),
      listDeploymentEventsFromTime: systemQuery({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const from = Number(args?.fromTs ?? args?.minDate ?? 0);
          const history = await runtime().listHistoryAsync({
            minTime: Number.isFinite(from) ? from : 0,
            limit: 100,
            offset: 0,
          });
          return history.entries.map((entry) => {
            const [component, table] = entry.tableName.includes("/")
              ? entry.tableName.split("/")
              : [null, entry.tableName];
            return {
              _id: `history_${entry.seq}`,
              _creationTime: entry.commitTs,
              action:
                entry.op === "insert"
                  ? "add_documents"
                  : entry.op === "delete"
                    ? "delete_documents"
                    : "update_documents",
              member_id: null,
              metadata: {
                component_id: null,
                component,
                table,
                document_ids: [entry.docId],
              },
            };
          });
        },
      }),
    },

    "_system/frontend/snapshotImport": {
      list: systemQuery({ args: {}, handler: () => [] }),
    },

    "_system/frontend/projectSettings": {
      default: systemQuery({
        args: {},
        handler: () => {
          const project = runtime().project.getSettings();
          return {
            name: project.name,
            deploymentType: "self-hosted",
            deploymentUrl: project.deploymentUrl,
            team: { name: project.teamName },
            project: { name: project.projectName },
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          };
        },
      }),
    },

    "_system/frontend/projectUsage": {
      default: systemQuery({
        args: {},
        handler: () => ({
          ...runtime().usageStats(500).totals,
          current: runtime().usageLimits.list(),
        }),
      }),
    },

    "_system/frontend/customDomains": {
      list: systemQuery({
        args: {},
        handler: () => runtime().project.listDomains(),
      }),
    },

    "_system/frontend/usageLimits": {
      default: systemQuery({
        args: {},
        handler: () => ({
          usageLimits: null,
          configured: false,
        }),
      }),
    },

    "_system/frontend/backendState": {
      backendState: systemQuery({
        args: {},
        handler: () => ({ system: "running", usage_limit: "none", user: "none" }),
      }),
    },

    "_system/frontend/deploymentState": {
      deploymentState: systemQuery({
        args: {},
        handler: () => ({ state: "running" }),
      }),
    },

    "_system/frontend/getVersion": {
      default: systemQuery({
        args: {},
        // dashboard 用 semver 解析这个值；返回一个合法版本而不是自定义字符串。
        handler: () => "1.49.0",
      }),
    },

    "_system/frontend/components": {
      list: systemQuery({ args: {}, handler: () => listComponentInfo(runtime()) }),
    },

    "_system/frontend/listEnvironmentVariables": {
      default: systemQuery({
        args: {},
        handler: () => runtime().project.listEnvironmentVariables(),
      }),
      set: systemMutation({
        args: {},
        handler: (_ctx: SystemContext, args: any) =>
          runtime().project.setEnvironmentVariables(args?.variables ?? []),
      }),
    },

    "_system/frontend/listAuthProviders": {
      default: systemQuery({ args: {}, handler: () => [] }),
    },

    "_system/frontend/listConfiguredSinks": {
      // 官方 dashboard 期望 `_log_sinks` 文档结构（config.type 等）。
      // 自托管 Vultro 还没有对应的 sink 存储，必须返回空数组，
      // 否则官方 Integrations 页面会因读取 `config.type` 崩溃。
      default: systemQuery({ args: {}, handler: () => [] }),
    },
    // Vultro 自托管 dashboard 自己的集成配置读写入口。
    // 与官方的 listConfiguredSinks 分开，避免把自定义结构暴露给官方页面。
    "_system/frontend/dashboardIntegrations": {
      default: systemQuery({
        args: {},
        handler: () => runtime().project.listIntegrations(),
      }),
      set: systemMutation({
        args: {},
        handler: (_ctx: SystemContext, args: any) =>
          runtime().project.setIntegration(args ?? {}),
      }),
      delete: systemMutation({
        args: {},
        handler: (_ctx: SystemContext, args: any) =>
          runtime().project.removeIntegration(String(args?.kind ?? "")),
      }),
    },

    "_system/frontend/latestExport": {
      default: systemQuery({ args: {}, handler: () => null }),
      latestCloudExport: systemQuery({ args: {}, handler: () => null }),
      listCloudBackups: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: any) => {
          const opts = args?.paginationOpts ?? {};
          return {
            page: [],
            isDone: true,
            continueCursor: String(opts.cursor ?? ""),
          };
        },
      }),
      canExportFileStorage: systemQuery({ args: {}, handler: () => true }),
    },

    "_system/frontend/fileStorageV2": {
      // 生成一次性的上传地址。官方 dashboard 的 Upload Files 会先拿到
      // URL，再把原始字节 POST 到 `/_storage/upload?token=...`；使用
      // mutation 是因为它会在数据库里写入一条带 TTL 的 upload token。
      generateUploadUrl: systemMutation({
        args: {},
        handler: (ctx: SystemContext, args: any) => {
          const componentId =
            typeof args?.componentId === "string" && args.componentId !== ""
              ? args.componentId
              : undefined;
          const storage = componentId
            ? runtime().component(componentId)?.storage
            : runtime().storage;
          if (!storage) throw new Error(`组件 ${componentId} 没有 storage`);
          return storage.generateUploadUrl();
        },
      }),
      // 批量删除文件；dashboard 的多选删除走这里。删除是幂等的：
      // 已不存在的 ID 只记入 missing，不让整批操作失败。
      deleteFiles: systemMutation({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          const componentId =
            typeof args?.componentId === "string" && args.componentId !== ""
              ? args.componentId
              : undefined;
          const storage = componentId
            ? runtime().component(componentId)?.storage
            : runtime().storage;
          if (!storage) return { deleted: 0, missing: [] };
          const ids: string[] = Array.isArray(args?.storageIds)
            ? args.storageIds.filter(
                (id: unknown): id is string => typeof id === "string",
              )
            : [];
          let deleted = 0;
          const missing: string[] = [];
          for (const id of ids) {
            if (await storage.delete(id)) deleted++;
            else missing.push(id);
          }
          return { deleted, missing };
        },
      }),
      numFiles: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: any) => {
          const componentId =
            typeof args?.componentId === "string" && args.componentId !== ""
              ? args.componentId
              : undefined;
          const target = componentId
            ? runtime().component(componentId)?.storage
            : runtime().storage;
          return target?.count() ?? 0;
        },
      }),
      fileMetadata: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: any) => {
          const opts = args?.paginationOpts ?? {};
          const numItems = Math.max(1, Math.min(Number(opts.numItems ?? 50), 200));
          const offset = Math.max(
            0,
            Number.parseInt(String(opts.cursor ?? "0"), 10) || 0,
          );
          const componentId =
            typeof args?.componentId === "string" && args.componentId !== ""
              ? args.componentId
              : undefined;
          const storage = componentId
            ? runtime().component(componentId)?.storage
            : runtime().storage;
          const listed = storage?.list({ limit: numItems, offset }) ?? {
            files: [],
            total: 0,
            limit: numItems,
            offset,
          };
          const page = listed.files.map((file) => ({
            ...file,
            url: storage?.getUrl(file._id) ?? file.url,
          }));
          return {
            page,
            isDone: offset + page.length >= listed.total,
            continueCursor: String(offset + page.length),
          };
        },
      }),
      getFile: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: any) => {
          if (!args?.storageId) return null;
          const componentId =
            typeof args?.componentId === "string" && args.componentId !== ""
              ? args.componentId
              : undefined;
          const storage = componentId
            ? runtime().component(componentId)?.storage
            : runtime().storage;
          const metadata = storage?.getMetadata(args.storageId);
          if (!metadata) return null;
          return { ...metadata, url: storage?.getUrl(args.storageId) };
        },
      }),
    },
  };
}

function cronScheduleJson(schedule: {
  type: string;
  seconds?: number;
  minutes?: number;
  hours?: number;
  minuteUTC?: number;
  hourUTC?: number;
  dayOfWeek?: string;
  day?: number;
  cron?: string;
}): any {
  if (schedule.type === "interval") {
    const seconds =
      schedule.seconds ??
      (schedule.minutes !== undefined
        ? schedule.minutes * 60
        : (schedule.hours ?? 0) * 3600);
    return { type: "interval", seconds: BigInt(seconds) };
  }
  if (schedule.type === "hourly") {
    return {
      type: "hourly",
      minuteUTC: schedule.minuteUTC !== undefined ? BigInt(schedule.minuteUTC) : null,
    };
  }
  if (schedule.type === "daily") {
    return {
      type: "daily",
      hourUTC: BigInt(schedule.hourUTC ?? 0),
      minuteUTC: schedule.minuteUTC !== undefined ? BigInt(schedule.minuteUTC) : null,
    };
  }
  if (schedule.type === "weekly") {
    const days = [
      "sunday",
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
    ];
    return {
      type: "weekly",
      dayOfWeek: BigInt(
        Math.max(0, days.indexOf((schedule.dayOfWeek ?? "").toLowerCase())),
      ),
      hourUTC: BigInt(schedule.hourUTC ?? 0),
      minuteUTC: schedule.minuteUTC !== undefined ? BigInt(schedule.minuteUTC) : null,
    };
  }
  if (schedule.type === "monthly") {
    return {
      type: "monthly",
      day: BigInt(schedule.day ?? 1),
      hourUTC: BigInt(schedule.hourUTC ?? 0),
      minuteUTC: schedule.minuteUTC !== undefined ? BigInt(schedule.minuteUTC) : null,
    };
  }
  return { type: "cron", cronExpr: schedule.cron ?? "* * * * *" };
}

/** 从文档 ID 中解析表名，供 system UDF 的审计/映射使用。 */
export function tableNameForDocument(runtime: Runtime, id: string): string | undefined {
  try {
    const decoded = decodeDocumentId(id);
    return runtime.store.getTableByNumber(decoded.tableNumber)?.name;
  } catch {
    return undefined;
  }
}
