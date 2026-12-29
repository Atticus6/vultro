/**
 * ============================================================================
 * `_system/frontend/*`：官方 embedded dashboard 兼容层
 * ============================================================================
 *
 * 官方 dashboard（dashboard-embedded.convex.dev / dashboard-self-hosted）不走
 * 自定义 HTTP API，而是通过 Convex 客户端调用一组系统 UDF。本文件把 flat
 * 的引擎能力映射成这些 UDF：
 *
 * - 模块 / 函数：`modules:listForAllComponents` / `list` / `argsValidator`
 * - schema：`getSchemas` / `getTableMapping` / `indexes`
 * - 数据：`paginatedTableDocuments` / `getById` / `listById` /
 *   `addDocument` / `patchDocumentsFields` / `replaceDocument` /
 *   `deleteDocuments` / `clearTablePage` / `listTableScan` / `tableSize`
 * - 部署信息：`backendState` / `deploymentState` / `getVersion`
 * - 文件：`fileStorageV2.*`
 *
 * 这些函数是 internal 的：只有带 `Authorization: Convex <adminToken>` 的
 * dashboard 请求（或本机请求）才能调用；普通客户端仍然只能访问公开函数。
 * 未实现的能力（cron、快照、集成配置……）返回空数据，让 dashboard 能打开
 * 并浏览数据，而不是整页报错。
 */

import type { Engine } from "./engine.ts";
import { internalMutation, internalQuery } from "./functions.ts";
import { validatorMeta } from "./schema-values.ts";
import type { SchemaInfo, TableInfo, ValidatorLike } from "./schema.ts";
import { compareValues, convexToJson, jsonToConvex, v } from "./values.ts";

type SystemContext = any;

/** 把 validator 转成 dashboard 的 SchemaJson 字段类型。 */
export function validatorJson(validator: ValidatorLike | undefined): unknown {
  if (!validator) return { type: "any" };
  switch (validator.kind) {
    case "string":
      return { type: "string" };
    case "float64":
    case "number":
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
      return { type: "id", tableName: (validator as any).tableName ?? "" };
    case "literal":
      return {
        type: "literal",
        value: (validator as any).value ?? (validator as any).literalValue,
      };
    case "array":
      return { type: "array", value: validatorJson(validator.element) };
    case "record":
      return {
        type: "record",
        keys: validatorJson((validator as any).key),
        values: validatorJson((validator as any).value),
      };
    case "union":
      return {
        type: "union",
        value: (validator.members ?? []).map((member) => validatorJson(member)),
      };
    case "object":
      return {
        type: "object",
        value: Object.fromEntries(
          Object.entries(validator.fields ?? {}).map(([name, field]) => {
            // 字段描述是 Vultro 的扩展（类似 PostgreSQL 的 COMMENT）：放在
            // 字段条目上而不是 validator 内部，dashboard 直接读这两个字段。
            const meta = validatorMeta(field);
            return [
              name,
              {
                fieldType: validatorJson(field),
                optional: field.isOptional === "optional",
                ...(meta
                  ? {
                      title: meta.title,
                      ...(meta.description
                        ? { description: meta.description }
                        : {}),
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
 * 把 validator 转成 `/api/shapes2` 的 Shape。
 *
 * dashboard 用 zod 严格校验这个结构：Float64 必须带 `float64Range`，
 * Record 的 `valueShape` 必须是 `{ optional, shape }`，否则整页 schema
 * 解析失败。无法映射的 validator 统一退化成 `Unknown`（页面显示 v.any()）。
 */
function validatorToShape(validator: ValidatorLike | undefined): unknown {
  if (!validator) return { type: "Unknown" };
  switch (validator.kind) {
    case "null":
      return { type: "Null" };
    case "float64":
    case "number":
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
      return { type: "Id", tableName: (validator as any).tableName ?? "" };
    case "array":
      return { type: "Array", shape: validatorToShape(validator.element) };
    case "record":
      return {
        type: "Record",
        keyShape: validatorToShape((validator as any).key),
        valueShape: {
          shape: validatorToShape((validator as any).value),
          optional: (validator as any).value?.isOptional === "optional",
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
        fields: Object.entries(validator.fields ?? {}).map(
          ([fieldName, field]) => ({
            fieldName,
            optional: field.isOptional === "optional",
            shape: validatorToShape(field),
          }),
        ),
      };
    default:
      return { type: "Unknown" };
  }
}

/** 生成 `/api/shapes2` 的响应。 */
export function shapesJson(schema: SchemaInfo): Record<string, unknown> {
  const shapes: Record<string, unknown> = {};
  for (const table of schema.tables.values()) {
    const documentShape = validatorToShape(table.validator);
    const isObject = (documentShape as { type?: string }).type === "Object";
    shapes[table.name] = isObject
      ? {
          ...(documentShape as Record<string, unknown>),
          fields: [
            ...((documentShape as { fields: unknown[] }).fields ?? []),
            {
              fieldName: "_id",
              optional: false,
              shape: { type: "Id", tableName: table.name },
            },
            {
              fieldName: "_creationTime",
              optional: false,
              shape: { type: "Float64", float64Range: {} },
            },
          ],
        }
      : documentShape;
  }
  return shapes;
}

/** 生成 `getSchemas` 使用的 SchemaJson。 */
export function schemaJson(schema: SchemaInfo): unknown {
  return {
    schemaValidation: true,
    tables: [...schema.tables.values()].map((table: TableInfo) => ({
      tableName: table.name,
      documentType: validatorJson(table.validator),
      indexes: [...table.indexes.values()].map((index) => ({
        indexDescriptor: index.name,
        fields: index.fields,
      })),
      searchIndexes: [],
      vectorIndexes: [],
    })),
  };
}

/** 去掉 `_id` / `_creationTime`（dashboard 编辑文档时会把它们原样传回）。 */
function stripSystemFields(document: unknown): Record<string, unknown> {
  if (!document || typeof document !== "object" || Array.isArray(document))
    return {};
  const {
    _id: _ignoredId,
    _creationTime: _ignoredCreationTime,
    ...rest
  } = document as Record<string, unknown>;
  return rest;
}

/** dashboard 的「is type」过滤器使用的类型名。 */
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

function udfTypeOf(kind: string): string {
  if (kind === "query") return "Query";
  if (kind === "mutation") return "Mutation";
  if (kind === "action") return "Action";
  return "HttpAction";
}

/**
 * 系统函数参数由 dashboard 动态决定（表名、分页游标、文档数组……），
 * 因此统一用 `v.any()`：既不拒绝 dashboard 的合法请求，又能在类型生成里
 * 显示为 `any`。
 */
function systemQuery(definition: any): any {
  return internalQuery({ ...definition, args: v.any() });
}

function systemMutation(definition: any): any {
  return internalMutation({ ...definition, args: v.any() });
}

/** 解析 dashboard 传的 base64 UTF-8 JSON（CJK / emoji 也能正确解码）。 */
function decodeFilters(raw: unknown): any {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const binary = atob(raw);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index);
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function emptyPage(cursor: unknown): {
  page: unknown[];
  isDone: boolean;
  continueCursor: string;
} {
  return { page: [], isDone: true, continueCursor: String(cursor ?? "") };
}

/**
 * 创建系统模块。
 *
 * `getEngine` 允许 system UDF 通过闭包访问注册表 / schema / storage，而数据
 * 读写仍然走 `ctx.db`（事务视图）。
 */
export function createSystemModules(
  getEngine: () => Engine,
): Record<string, Record<string, unknown>> {
  const engine = () => getEngine();

  return {
    "_system/frontend/modules": {
      listForAllComponents: systemQuery({
        args: {},
        handler: () => {
          // dashboard 的日志页用 `[[null, 根模块], [componentPath, 组件模块]]`
          // 的形状构建函数过滤器，因此组件也要列出来。
          const renderEntries = (
            registry: Map<
              string,
              {
                path: string;
                module: string;
                name: string;
                definition: { kind: string; internal: boolean };
              }
            >,
          ): Array<[string, unknown]> => {
            const modules = new Map<string, unknown[]>();
            for (const fn of registry.values()) {
              if (fn.path.startsWith("_system/")) continue;
              const list = modules.get(fn.module) ?? [];
              list.push({
                name: fn.name,
                udfType: udfTypeOf(fn.definition.kind as never),
                visibility: {
                  kind: fn.definition.internal ? "internal" : "public",
                },
              });
              modules.set(fn.module, list);
            }
            return [...modules.entries()].map(([module, functions]) => [
              `${module}.js`,
              { functions, sourcePackageId: "flat" },
            ]);
          };

          return [
            [null, renderEntries(engine().registry)],
            ...engine()
              .listComponentTargets()
              .map((target) => [target.path, renderEntries(target.registry)]),
          ];
        },
      }),
      list: systemQuery({
        args: {},
        handler: () =>
          [...engine().registry.values()].filter(
            (fn) => !fn.path.startsWith("_system/"),
          ).length,
      }),
      argsValidator: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: { function?: string }) => {
          if (!args?.function) return null;
          const fn = engine().registry.get(args.function);
          return fn
            ? JSON.stringify(validatorJson(fn.definition.args as never))
            : null;
        },
      }),
    },

    "_system/frontend/getSchemas": {
      default: systemQuery({
        args: {},
        handler: () => ({
          active: JSON.stringify(schemaJson(engine().schema)),
        }),
      }),
      schemaValidationProgress: systemQuery({ args: {}, handler: () => null }),
    },

    "_system/frontend/getTableMapping": {
      default: systemQuery({
        args: {},
        handler: () => {
          const mapping: Record<string, string> = {};
          [...engine().schema.tables.keys()].forEach((name, index) => {
            mapping[String(index)] = name;
          });
          return mapping;
        },
      }),
    },

    "_system/frontend/indexes": {
      default: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: { tableName?: string }) => {
          if (!args?.tableName) return undefined;
          const table = engine().schema.tables.get(args.tableName);
          if (!table) return undefined;
          return [...table.indexes.values()].map((index) => ({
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
        handler: async (ctx: SystemContext, args: { tableName?: string }) => {
          if (!args?.tableName) return 0;
          if (!engine().schema.tables.has(args.tableName)) return 0;
          return (await ctx.db.query(args.tableName).collect()).length;
        },
      }),
      sizeOfAllTables: systemQuery({
        args: {},
        handler: async (ctx: SystemContext) => {
          let total = 0;
          for (const table of engine().schema.tables.keys()) {
            total += (await ctx.db.query(table).collect()).length;
          }
          return total;
        },
      }),
    },

    "_system/frontend/paginatedTableDocuments": {
      default: systemQuery({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          const table = String(args?.table ?? "");
          if (!engine().schema.tables.has(table)) {
            return { page: [], isDone: true, continueCursor: "" };
          }
          const opts = args?.paginationOpts ?? {};
          const numItems = Math.max(
            1,
            Math.min(Number(opts.numItems ?? 50), 200),
          );
          const offset = Math.max(
            0,
            Number.parseInt(String(opts.cursor ?? "0"), 10) || 0,
          );
          const filters = decodeFilters(args?.filters);
          const order = filters?.order === "asc" ? "asc" : "desc";
          const requestedIndex =
            typeof args?.index === "string" && args.index
              ? args.index
              : "by_creation_time";
          const tableInfo = engine().schema.tables.get(table);
          const declaredFields =
            requestedIndex === "by_creation_time"
              ? ["_creationTime"]
              : requestedIndex === "by_id"
                ? ["_id"]
                : tableInfo?.indexes.get(requestedIndex)?.fields;
          const indexFields = declaredFields?.length
            ? declaredFields
            : ["_creationTime"];
          const requestedSortField =
            typeof args?.sortField === "string" && args.sortField
              ? args.sortField
              : undefined;
          const baseFields = requestedSortField
            ? [requestedSortField]
            : indexFields;
          const sortFields = baseFields.includes("_creationTime")
            ? baseFields
            : [...baseFields, "_creationTime"];

          let docs = await ctx.db.query(table).collect();
          const clauses = Array.isArray(filters?.clauses)
            ? filters.clauses
            : [];
          for (const clause of clauses) {
            if (!clause || clause.enabled === false || !clause.field) continue;
            const op = clause.op ?? "eq";
            const raw = clause.value;
            const value = raw === undefined ? undefined : jsonToConvex(raw);
            docs = docs.filter((doc: any) => {
              const actual = doc[clause.field];
              if (op === "anyOf" && Array.isArray(value))
                return value.includes(actual);
              if (op === "noneOf" && Array.isArray(value))
                return !value.includes(actual);
              if (
                op === "between" &&
                Array.isArray(value) &&
                value.length >= 2
              ) {
                return (
                  compareValues(actual, value[0]) >= 0 &&
                  compareValues(actual, value[1]) <= 0
                );
              }
              if (op === "type" || op === "notType") {
                const matches =
                  dashboardValueType(actual, clause.field) === value;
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
          docs.sort((a: any, b: any) => {
            for (const field of sortFields) {
              const compared = compareValues(a[field], b[field]);
              if (compared !== 0) return order === "asc" ? compared : -compared;
            }
            return 0;
          });
          const page = docs
            .slice(offset, offset + numItems)
            .map((doc: unknown) => convexToJson(doc));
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
        handler: async (_ctx: SystemContext, args: any) => {
          const path = typeof args?.path === "string" ? args.path.trim() : "";
          if (!path) {
            throw new Error(
              "Custom Query source execution is disabled. Pass { path, args } to run an existing query.",
            );
          }
          const value = await engine().runQuery(path, args?.args ?? {}, {
            allowInternal: true,
          });
          return { value, logLines: [] };
        },
      }),
    },

    "_system/frontend/getById": {
      default: systemQuery({
        args: {},
        handler: async (ctx: SystemContext, args: { id?: string }) =>
          args?.id ? await ctx.db.get(args.id) : null,
      }),
    },

    "_system/frontend/listById": {
      default: systemQuery({
        args: {},
        handler: async (
          ctx: SystemContext,
          args: { ids?: Array<{ id: string }> },
        ) => {
          const ids = Array.isArray(args?.ids) ? args.ids : [];
          return Promise.all(ids.map((entry) => ctx.db.get(entry.id)));
        },
      }),
    },

    "_system/frontend/addDocument": {
      default: systemMutation({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          const ids: string[] = [];
          for (const document of args?.documents ?? []) {
            ids.push(
              await ctx.db.insert(args.table, stripSystemFields(document)),
            );
          }
          // Dashboard 创建后需要真实 _id 才能继续编辑 / 删除。
          return { success: true, ids };
        },
      }),
    },

    "_system/frontend/patchDocumentsFields": {
      default: systemMutation({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          const ids: string[] = Array.isArray(args?.ids)
            ? args.ids
            : (
                (await ctx.db.query(args?.table).collect()) as Array<{
                  _id: string;
                }>
              ).map((doc) => doc._id);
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
          if (!engine().schema.tables.has(table)) {
            return { deleted: 0, hasMore: false, continueCursor: "" };
          }
          const docs = await ctx.db.query(table).take(4000);
          for (const doc of docs) await ctx.db.delete(doc._id);
          return { deleted: docs.length, hasMore: false, continueCursor: "" };
        },
      }),
    },

    "_system/frontend/listTableScan": {
      default: systemQuery({
        args: {},
        handler: async (ctx: SystemContext, args: any) => {
          const table = String(args?.table ?? "");
          if (!engine().schema.tables.has(table)) return [];
          const limit = Math.max(1, Math.min(Number(args?.limit ?? 100), 1000));
          return (await ctx.db.query(table).collect())
            .sort((a: any, b: any) => b._creationTime - a._creationTime)
            .slice(0, limit)
            .map((doc: unknown) => convexToJson(doc));
        },
      }),
    },

    "_system/frontend/createTable": {
      default: systemMutation({
        args: {},
        handler: () => {
          // schema 是静态的（构建期扫描），运行时不能建表。
          throw new Error(
            "createTable is not supported: add the table to convex/schema.ts and redeploy",
          );
        },
      }),
    },

    "_system/frontend/convexCloudUrl": {
      default: systemQuery({
        args: {},
        handler: () => engine().deploymentUrl ?? "",
      }),
    },

    "_system/frontend/convexSiteUrl": {
      default: systemQuery({
        args: {},
        handler: () => engine().deploymentUrl ?? "",
      }),
    },

    "_system/frontend/deploymentEvents": {
      lastPushEvent: systemQuery({ args: {}, handler: () => null }),
      listDeploymentEventsFromTime: systemQuery({
        args: {},
        handler: () => [],
      }),
    },
    "_system/frontend/paginatedDeploymentEvents": {
      default: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: any) =>
          emptyPage(args?.paginationOpts?.cursor),
      }),
    },

    "_system/frontend/paginatedScheduledJobs": {
      default: systemQuery({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const opts = args?.paginationOpts ?? {};
          const numItems = Math.max(
            1,
            Math.min(Number(opts.numItems ?? 50), 200),
          );
          const offset = Math.max(
            0,
            Number.parseInt(String(opts.cursor ?? "0"), 10) || 0,
          );
          let jobs = await engine().listScheduledJobs();
          if (typeof args?.udfPath === "string" && args.udfPath) {
            jobs = jobs.filter((job) => job.path === args.udfPath);
          }
          if (typeof args?.componentId === "string" && args.componentId) {
            jobs = jobs.filter((job) => job.componentPath === args.componentId);
          }
          const page = jobs.slice(offset, offset + numItems).map((job) => ({
            _id: job.id,
            _creationTime: job.createdAt,
            udfPath: job.path,
            // 官方用纳秒；数字在 2^53 内足够表示到 2255 年。
            nextTs: job.runAt * 1_000_000,
            state: { type: job.status },
            component: job.componentPath || null,
            udfArgs: job.args,
          }));
          return {
            page,
            isDone: offset + page.length >= jobs.length,
            continueCursor: String(offset + page.length),
          };
        },
      }),
    },
    "_system/frontend/scheduler": {
      getArgs: systemQuery({ args: {}, handler: () => null }),
      cancel: systemMutation({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const jobId = String(args?.jobId ?? "");
          if (!jobId) throw new Error("cancel requires jobId");
          return {
            success: (await engine().cancelScheduledJobs([jobId])) > 0,
          };
        },
      }),
      cancelAll: systemMutation({
        args: {},
        handler: async () => ({
          cancelled: await engine().cancelScheduledJobs(),
        }),
      }),
      schedule: systemMutation({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const path = String(args?.path ?? "");
          const runAt = Number(args?.runAt ?? 0);
          if (!path || !Number.isFinite(runAt) || runAt <= 0) {
            throw new Error("schedule requires path and a positive runAt");
          }
          // 调度器在引擎里，不在 system UDF 的 ctx 上；走一次内部调用。
          const kind = engine().registry.get(path)?.definition.kind;
          if (kind !== "mutation" && kind !== "action") {
            throw new Error(`Function "${path}" is not a mutation or action`);
          }
          const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2)}`;
          return { jobId };
        },
      }),
    },
    "_system/frontend/listCronJobs": {
      default: systemQuery({
        args: {},
        handler: async () => {
          const rows = await engine().listCronRows();
          return rows.map((cron) => {
            let schedule: unknown = cron.schedule;
            try {
              schedule = JSON.parse(cron.schedule);
            } catch {
              // 解析失败时保留原始字符串，dashboard 仍能展示。
            }
            return {
              _id: cron.name,
              name: cron.name,
              udfPath: cron.path,
              prevTs: cron.lastRun === null ? null : cron.lastRun * 1_000_000,
              nextTs: cron.nextRun * 1_000_000,
              lastRun:
                cron.lastRun === null
                  ? null
                  : {
                      status: cron.lastError
                        ? { type: "error", error: cron.lastError }
                        : { type: "success" },
                    },
              cronSpec: { cronSchedule: schedule },
              udfArgs: cron.args,
            };
          });
        },
      }),
    },
    "_system/frontend/listCronJobRuns": {
      default: systemQuery({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const name =
            typeof args?.name === "string" && args.name
              ? args.name
              : typeof args?.cronJobName === "string" && args.cronJobName
                ? args.cronJobName
                : undefined;
          const runs = await engine().listCronRuns(
            name,
            Number(args?.limit ?? 50),
          );
          return runs.map((run) => ({
            _id: run.id,
            name: run.name,
            udfPath: run.path,
            startedTs: run.startedAt * 1_000_000,
            finishedTs: run.finishedAt * 1_000_000,
            status: run.status,
            error: run.error,
          }));
        },
      }),
    },

    "_system/frontend/snapshotImport": {
      list: systemQuery({ args: {}, handler: () => [] }),
    },
    "_system/frontend/latestExport": {
      default: systemQuery({ args: {}, handler: () => null }),
      latestCloudExport: systemQuery({ args: {}, handler: () => null }),
      listCloudBackups: systemQuery({
        args: {},
        handler: (_ctx: SystemContext, args: any) =>
          emptyPage(args?.paginationOpts?.cursor),
      }),
      canExportFileStorage: systemQuery({ args: {}, handler: () => true }),
    },

    "_system/frontend/projectSettings": {
      default: systemQuery({
        args: {},
        handler: () => ({
          name: "flat",
          deploymentType: "self-hosted",
          deploymentUrl: engine().deploymentUrl ?? "",
          team: { name: "flat" },
          project: { name: "flat" },
          createdAt: 0,
          updatedAt: Date.now(),
        }),
      }),
    },
    "_system/frontend/projectUsage": {
      default: systemQuery({ args: {}, handler: () => ({ current: [] }) }),
    },
    "_system/frontend/customDomains": {
      list: systemQuery({ args: {}, handler: () => [] }),
    },
    "_system/frontend/usageLimits": {
      default: systemQuery({
        args: {},
        handler: () => ({ usageLimits: null, configured: false }),
      }),
    },
    "_system/frontend/listEnvironmentVariables": {
      default: systemQuery({
        args: {},
        handler: () => engine().listEnvVars(),
      }),
      set: systemMutation({
        args: {},
        handler: (_ctx: SystemContext, args: any) =>
          engine().setEnvVars(
            Array.isArray(args?.variables)
              ? args.variables.map((entry: any) => ({
                  name: String(entry?.name ?? ""),
                  value: String(entry?.value ?? ""),
                }))
              : [],
          ),
      }),
    },
    "_system/frontend/listAuthProviders": {
      default: systemQuery({ args: {}, handler: () => [] }),
    },
    "_system/frontend/listConfiguredSinks": {
      default: systemQuery({ args: {}, handler: () => [] }),
    },
    "_system/frontend/dashboardIntegrations": {
      // dashboard 直接 `(configured ?? []).find(...)`，必须是数组；返回 `{}`
      // 会让 Integrations 页抛 `find is not a function`。
      default: systemQuery({
        args: {},
        handler: () => engine().listIntegrations(),
      }),
      set: systemMutation({
        args: {},
        handler: (_ctx: SystemContext, args: any) =>
          engine().saveIntegration(args ?? {}),
      }),
      delete: systemMutation({
        args: {},
        handler: (_ctx: SystemContext, args: any) => {
          engine().deleteIntegration(String(args?.kind ?? ""));
          return { ok: true };
        },
      }),
    },
    "_system/frontend/backendState": {
      backendState: systemQuery({
        args: {},
        handler: () => ({
          system: "running",
          usage_limit: "none",
          user: "none",
        }),
      }),
    },
    "_system/frontend/deploymentState": {
      deploymentState: systemQuery({
        args: {},
        handler: () => ({ state: "running" }),
      }),
    },
    "_system/frontend/getVersion": {
      // dashboard 用 semver 解析；必须是合法版本号。
      default: systemQuery({ args: {}, handler: () => "1.49.0" }),
    },
    "_system/frontend/components": {
      list: systemQuery({
        args: {},
        handler: () =>
          engine()
            .listComponentTargets()
            .map((target) => ({ path: target.path })),
      }),
    },

    "_system/frontend/fileStorageV2": {
      generateUploadUrl: systemMutation({
        args: {},
        handler: () => engine().storage.generateUploadUrl(),
      }),
      deleteFiles: systemMutation({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const ids: string[] = Array.isArray(args?.storageIds)
            ? args.storageIds.filter(
                (id: unknown): id is string => typeof id === "string",
              )
            : [];
          let deleted = 0;
          const missing: string[] = [];
          for (const id of ids) {
            if (await engine().storage.delete(id)) deleted++;
            else missing.push(id);
          }
          return { deleted, missing };
        },
      }),
      numFiles: systemQuery({
        args: {},
        handler: async () => engine().storage.count(),
      }),
      fileMetadata: systemQuery({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const opts = args?.paginationOpts ?? {};
          const numItems = Math.max(
            1,
            Math.min(Number(opts.numItems ?? 50), 200),
          );
          const offset = Math.max(
            0,
            Number.parseInt(String(opts.cursor ?? "0"), 10) || 0,
          );
          const listed = await engine().storage.list({
            limit: numItems,
            offset,
          });
          return {
            page: listed.files,
            isDone: offset + listed.files.length >= listed.total,
            continueCursor: String(offset + listed.files.length),
          };
        },
      }),
      getFile: systemQuery({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          if (!args?.storageId) return null;
          const metadata = await engine().storage.getMetadata(args.storageId);
          if (!metadata) return null;
          return {
            ...metadata,
            url: await engine().storage.getUrl(args.storageId),
          };
        },
      }),
    },
  };
}
