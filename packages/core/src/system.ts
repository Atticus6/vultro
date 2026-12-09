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
import { validatorMeta } from "./schema-values.ts";

/**
 * ============================================================================
 * `_system/frontend/*` compatibility layer for the Convex self-hosted dashboard
 * ============================================================================
 *
 * The official dashboard (dashboard-embedded.convex.dev / dashboard-self-hosted)
 * does not use a custom HTTP API; it queries a set of system UDFs through the
 * Convex client. This file implements the parts that map onto existing Vultro
 * capabilities:
 *
 * - Modules / functions: modules:listForAllComponents, modules:argsValidator
 * - Schema: getSchemas, getTableMapping, indexes
 * - Data: paginatedTableDocuments, getById, listById, addDocument,
 *   patchDocumentsFields, replaceDocument, deleteDocuments, clearTablePage,
 *   tableSize
 * - Deployment info: backendState, deploymentState, getVersion
 * - Files: fileStorageV2.numFiles / fileMetadata
 *
 * These functions are internal: only dashboard requests carrying
 * `Authorization: Convex <admin key>` (or a local admin WebSocket connection) may
 * call them, while ordinary clients can still only reach the user's own public
 * functions.
 *
 * Hosted-platform capabilities that are not implemented (component marketplace,
 * deployment snapshots, integration config, ...) return empty data so the
 * official dashboard can at least open and browse data instead of erroring out.
 */

type SystemContext = any;

/**
 * System UDFs receive the argument object sent by the official dashboard
 * directly (its shape changes per page), so argsValidator is `v.any()` to avoid
 * rejecting a request just because it carries an extra componentId. Actual access
 * control is enforced by `isSystem` plus an admin request.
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
            // Field descriptions are a Vultro extension (similar to PostgreSQL
            // COMMENT); they live on the field entry rather than inside the
            // validator JSON, and the dashboard reads them directly.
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
 * Converts a Convex validator into the official dashboard's `/api/shapes2` Shape.
 *
 * The dashboard validates the response strictly with zod
 * (`z.discriminatedUnion("type", ...)`), and a single missing field makes the
 * whole schema fail to parse and the page show
 * "Couldn't load the schema.". The official Shape must therefore be matched
 * exactly:
 *
 * - `Float64` must include `float64Range` (`{ hasSpecialValues?: boolean }`);
 * - `Record`'s `valueShape` is `{ optional, shape }`, not a bare Shape;
 * - unknown validators degrade to `Unknown`, which the dashboard shows as `v.any()`.
 *
 * The Data / Schema pages use this structure to render the "Generated schema" and
 * the suggested `defineTable()` code. The missing `_id` / `_creationTime` are
 * added by `shapesJson` so `displaySchemaFromShapes` filters down to the correct
 * field list.
 */
function validatorToShape(validator: AnyValidator | undefined): unknown {
  if (!validator) return { type: "Unknown" };
  switch (validator.kind) {
    case "null":
      return { type: "Null" };
    case "float64":
    case "number":
      // The official Shape's Float64 variant declares float64Range as required;
      // omitting it makes the dashboard's zod validation fail outright.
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
    // literal / function / commitTs and friends have no Shape variant; use
    // Unknown so the dashboard falls back to `v.any()` instead of crashing the
    // display layer.
    default:
      return { type: "Unknown" };
  }
}

/**
 * Builds the `/api/shapes2` response: table name -> document Shape.
 *
 * A component Runtime's schema uses local component table names (for example
 * `items`), so the caller only passes the target Runtime and does not deal with
 * the `<component>/<table>` prefix itself.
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
              // Consistent with validatorToShape: Float64 must carry float64Range.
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

/** Maps a Vultro schema into the SchemaJson expected by the dashboard. */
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
      // The dashboard's Schema graph draws search and vector index nodes from
      // `searchIndexes` / `vectorIndexes`; the previous hardcoded empty arrays
      // silently dropped those two index kinds, which diverged from Convex Cloud
      // behavior.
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
 * Maps the runtime value of a document field to the type name used by the
 * dashboard's "is type" filter.
 *
 * The official dashboard exposes string / boolean / number / bigint / null /
 * object / array / id / bytes / unset. Vultro's storage layer keeps both Convex Id
 * values and plain strings as strings, so only the field name distinguishes them:
 * `_id` counts as id. Everything else is classified by the JS runtime value, which
 * matches the official filter results.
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
 * Removes a document's system fields (`_id` / `_creationTime`).
 *
 * The dashboard's "edit document" panel sends the whole document back (including
 * `_id` and `_creationTime`), while the database's `insert / patch / replace` all
 * reject system fields. Stripping them here keeps the database in sole control of
 * IDs and creation times.
 *
 * Note: `replace` still keeps the existing `_creationTime`, so after stripping the
 * semantics match the Convex dashboard — editing content never changes document
 * identity.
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
 * Creates the system module map.
 *
 * It uses `internalQuery` / `internalMutation`, so `isSystem` is true; the Runtime
 * only allows them on dashboard admin requests.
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
              // The official dashboard encodes the JSON as UTF-8 bytes first and
              // then base64; a plain atob would turn multi-byte characters into
              // mojibake. Decode with the same byte semantics so filter values
              // with CJK characters / emoji also work.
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
          // The dashboard's index dropdown is not just a sort toggle: after
          // switching to an index, documents are ordered by that index's field
          // order (ties broken by `_creationTime`) and the pagination cursor
          // follows that order. Sort the full table server-side before slicing so
          // the order stays consistent across pages.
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
          // An explicit sort from the column header menu wins over the index;
          // otherwise sort by the index fields.
          const requestedSortField =
            typeof args?.sortField === "string" && args.sortField
              ? args.sortField
              : undefined;
          const baseFields = requestedSortField ? [requestedSortField] : indexFields;
          // Ordinary Convex indexes implicitly append `_creationTime`; even when a
          // declared index lacks it, it is needed to keep the order of documents
          // with equal values stable.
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
              // The dashboard's numeric / time filters provide "is between" with
              // closed-interval semantics: both bounds are included, hence >= / <=
              // rather than > / <.
              if (op === "between" && Array.isArray(value) && value.length >= 2) {
                return (
                  compareValues(actual, value[0]) >= 0 &&
                  compareValues(actual, value[1]) <= 0
                );
              }
              // "is type" / "is not type" match the actual runtime type of the
              // value; `_id` is an Id type in Convex rather than a plain string and
              // needs its own marker.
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
          // Custom Query no longer executes arbitrary source. As in Concave, the
          // runtime only runs already generated / built queries; the Dashboard /
          // CLI just passes a function path and arguments. `ctx.runQuery` enforces
          // that the target is a query, so mutations / actions cannot be smuggled
          // in here.
          const path = typeof args?.path === "string" ? args.path.trim() : "";
          if (!path) {
            throw new Error(
              "Custom Query source execution is disabled. Pass { path, args } " +
                "to run an existing query function.",
            );
          }
          const value = await ctx.runQuery(path as never, args?.args ?? {});
          return { value, logLines: [] };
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
      /** Cancels a waiting scheduled job immediately. */
      cancel: systemMutation({
        args: {},
        handler: async (_ctx: SystemContext, args: any) => {
          const jobId = String(args?.jobId ?? "");
          if (!jobId) throw new Error("cancel requires jobId");
          await runtime().cancelRemoteJob(jobId);
          return { success: true };
        },
      }),
      /** Cancels all pending / running jobs (the dashboard's Cancel All). */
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
       * Schedules a mutation / action manually from the dashboard.
       *
       * It uses the same `scheduleRemoteJob` path as `ctx.scheduler.runAt`, so
       * argument validation and function type restrictions are identical to
       * business code.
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
              // The dashboard's JSON editor may send `_id` / `_creationTime` back;
              // those fields are managed by the database and a plain insert would
              // be rejected, so strip them first.
              //
              // Must await: with the D1 / SQL store `insert` returns a Promise, so
              // schema validation runs *after* the handler resolved. The mutation
              // then reports success for a document that was never written, and the
              // rejection surfaces as an unhandled rejection that terminates the
              // Bun / Node process (regression test in `packages/runtime-bun`).
              await ctx.db.insert(args.table, stripSystemFields(document));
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
          // Must await: under D1 `patch` returns a Promise, and a missing await
          // runs the write after the transaction commits, which looks like
          // "saved successfully but the data did not change".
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
          // The edit panel sends the full document back (including `_id` /
          // `_creationTime`), while replace expects user fields; the database keeps
          // system fields, so strip them here.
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
            // Same as patch: under D1 asynchronous transactions, delete must be
            // awaited to actually persist.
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
          // Under D1 asynchronous transactions `take` returns a Promise; a missing
          // await yields `{}`, which can be neither iterated nor deleted (a past
          // bug: "docs is not iterable").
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
        // The dashboard parses this with semver; return a valid version rather
        // than a custom string.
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
      // The official dashboard expects `_log_sinks` document shapes (config.type
      // and friends). Self-hosted Vultro has no sink storage yet, so this must
      // return an empty array; otherwise the official Integrations page crashes
      // while reading `config.type`.
      default: systemQuery({ args: {}, handler: () => [] }),
    },
    // Read / write endpoint for the Vultro self-hosted dashboard's own
    // integration config. Kept separate from the official listConfiguredSinks so
    // the custom shape is not exposed to official pages.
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
      // Generates a one-off upload URL. The dashboard's Upload Files first obtains
      // the URL and then POSTs the raw bytes to `/_storage/upload?token=...`; a
      // mutation is used because it writes an upload token with a TTL to the
      // database.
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
          if (!storage) throw new Error(`Component ${componentId} has no storage`);
          return storage.generateUploadUrl();
        },
      }),
      // Bulk delete of files; the dashboard's multi-select delete goes here.
      // Deleting is idempotent: IDs that no longer exist are only reported in
      // `missing` and do not fail the whole batch.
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

/** Resolves the table name from a document ID, used by the system UDFs for auditing / mapping. */
export function tableNameForDocument(runtime: Runtime, id: string): string | undefined {
  try {
    const decoded = decodeDocumentId(id);
    return runtime.store.getTableByNumber(decoded.tableNumber)?.name;
  } catch {
    return undefined;
  }
}
