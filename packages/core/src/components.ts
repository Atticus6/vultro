import { ScopedDocumentStore, type DocumentStore } from "./database.ts";
import { readSchema, type SchemaInfo, type TableInfo } from "./schema.ts";
import { Runtime, type RuntimeOptions } from "./runtime.ts";

/**
 * ============================================================================
 * Convex components (runtime composition)
 * ============================================================================
 *
 * Convex resolves components at build time: the CLI analyses `convex.config.ts` and
 * generates component paths. Vultro offers a runtime composition entry instead:
 *
 * ```ts
 * createRuntime({
 *   schema,
 *   modules: { messages },
 *   components: {
 *     counter: {
 *       schema: counterSchema,
 *       modules: { counter: counterFns },
 *       // Components can mount sub-components; the runtime builds parent.child paths.
 *       components: {
 *         notes: { schema: notesSchema, modules: { notes: notesFns } },
 *       },
 *     },
 *   },
 * });
 * ```
 *
 * Every component gets its own schema / table namespace and function registry, but shares:
 * - the same Durable Object SQLite;
 * - the same transaction lock and commit version;
 * - the same `onCommit` sync notification.
 *
 * Under the hood tables use `<component path>/<table>` as the physical name (nested
 * components give `parent/child/table`), and `ctx.db.query("items")` inside a component
 * is remapped by ScopedDocumentStore, so user code stays standard Convex.
 *
 * Component paths always use `.` (`parent.child`) because the Convex client, the official
 * dashboard and `componentPath` all use that form; SQLite physical table names use `/`
 * instead, so they cannot be confused with function module paths.
 */

export interface ComponentDefinitionInput {
  /** The component's `defineSchema()`; omit it to indicate no tables. */
  schema?: unknown;
  /** Component module map; key names and function paths follow the same rules as `app`. */
  modules: Record<string, unknown>;
  /** Child components that continue to mount (recursive). */
  components?: Record<string, ComponentDefinitionInput>;
}

export interface RuntimeGraphOptions extends RuntimeOptions {
  components?: Record<string, ComponentDefinitionInput>;
}

function normalizeSchema(schema: unknown): SchemaInfo {
  if (
    schema &&
    typeof schema === "object" &&
    "tables" in schema &&
    (schema as { tables?: unknown }).tables instanceof Map
  ) {
    return schema as SchemaInfo;
  }
  return readSchema(schema as Parameters<typeof readSchema>[0]);
}

function cloneTable(table: TableInfo, name: string): TableInfo {
  return { ...table, name, number: table.number };
}

/**
 * Component build plan: expand the user-supplied nested definition into a tree with full
 * paths.
 *
 * `path` is used for the runtime / Dashboard / `componentPath` (`parent.child`);
 * `prefix` is used for SQLite table names and ScopedDocumentStore (`parent/child`).
 */
interface ComponentPlan {
  name: string;
  path: string;
  prefix: string;
  definition: ComponentDefinitionInput;
  schema: SchemaInfo;
  children: ComponentPlan[];
}

function planComponents(
  definitions: Record<string, ComponentDefinitionInput> | undefined,
  parentPath: string,
  parentPrefix: string,
): ComponentPlan[] {
  return Object.entries(definitions ?? {}).map(([name, definition]) => {
    if (name.includes(".") || name.includes("/")) {
      throw new Error(
        `Component name "${name}" must not contain "." or "/"; nested components are declared with components: { ... }`,
      );
    }
    const path = parentPath ? `${parentPath}.${name}` : name;
    const prefix = parentPrefix ? `${parentPrefix}/${name}` : name;
    return {
      name,
      path,
      prefix,
      definition,
      schema: normalizeSchema(definition.schema),
      children: planComponents(definition.components, path, prefix),
    } satisfies ComponentPlan;
  });
}

/**
 * Create the runtime graph with components.
 *
 * Without components, behaves exactly like `new Runtime(options)`; with components it
 * first creates a DocumentStore merging app and all nested component tables, then
 * recursively creates the parent Runtime and each component's child Runtime.
 */
export function createRuntimeGraph(options: RuntimeGraphOptions): Runtime {
  const plans = planComponents(options.components, "", "");
  if (plans.length === 0) {
    if (!options.storeFactory) return new Runtime(options);
    const appSchema = normalizeSchema(options.schema);
    const store = options.storeFactory(appSchema);
    store.initialize();
    return new Runtime({ ...options, schema: appSchema, store });
  }

  const appSchema = normalizeSchema(options.schema);
  const merged: SchemaInfo = { tables: new Map(), order: [] };
  for (const name of appSchema.order) {
    const table = appSchema.tables.get(name);
    if (table) {
      merged.tables.set(name, table);
      merged.order.push(name);
    }
  }

  const addTables = (plansToAdd: ComponentPlan[]): void => {
    for (const plan of plansToAdd) {
      for (const tableName of plan.schema.order) {
        const table = plan.schema.tables.get(tableName);
        if (!table) continue;
        const mergedName = `${plan.prefix}/${tableName}`;
        merged.tables.set(mergedName, cloneTable(table, mergedName));
        merged.order.push(mergedName);
      }
      addTables(plan.children);
    }
  };
  addTables(plans);

  const store =
    options.store ??
    (options.storeFactory
      ? options.storeFactory(merged)
      : options.docStore
        ? options.docStore.create(options.runtime ?? "node", {
            schema: merged,
            ...(options.sql ? { sql: options.sql } : {}),
            ...(options.d1 ? { d1: options.d1 } : {}),
            ...(options.postgres ? { postgres: options.postgres.client } : {}),
            ...(options.mysql ? { mysql: options.mysql.client } : {}),
          })
        : (() => {
            throw new Error(
              "Runtime graph requires `store`, `storeFactory` or `docStore`",
            );
          })());
  store.initialize();

  const parent = new Runtime({ ...options, schema: appSchema, store });

  /**
   * Recursively creates a component Runtime.
   *
   * Child runtimes use the full prefix (`parent/child`) for their store and the full path
   * (`parent.child`) for their namespace, so that storage / scheduler / cron isolation
   * keys and the Dashboard's `componentId` stay fully consistent.
   */
  const createChild = (plan: ComponentPlan, owner: Runtime): void => {
    const scopedSchema: SchemaInfo = { tables: new Map(), order: [] };
    for (const tableName of plan.schema.order) {
      const mergedTable = merged.tables.get(`${plan.prefix}/${tableName}`);
      if (!mergedTable) continue;
      scopedSchema.tables.set(tableName, cloneTable(mergedTable, tableName));
      scopedSchema.order.push(tableName);
    }

    const scopedStore = new ScopedDocumentStore(store, plan.prefix);
    const child = new Runtime({
      sql: options.sql,
      schema: scopedSchema,
      modules: plan.definition.modules,
      namespace: plan.path,
      // Components need both their own namespace and top-level resolution for function
      // handles.
      root: parent.root,
      store: scopedStore as unknown as DocumentStore,
      lock: parent.lock,
      onCommit: options.onCommit,
      onSchedule: options.onSchedule,
      deploymentUrl: options.deploymentUrl,
      prefix: options.prefix,
      cloudUrl: options.cloudUrl,
      jwt: options.jwt,
      verifyToken: options.verifyToken,
      // The storage factory creates instances per namespace; components get their own
      // isolated metadata view.
      storage: options.storage,
      docStore: options.docStore,
      runtime: options.runtime,
      env: options.env,
      blobs: options.blobs,
      backend: options.backend,
      d1: options.d1,
      cloudflare: options.cloudflare,
      cloudAccount: options.cloudAccount,
      vectorize: options.vectorize,
    });
    owner.components.set(plan.name, child);
    for (const nested of plan.children) createChild(nested, child);
  };

  for (const plan of plans) createChild(plan, parent);

  return parent;
}

/** Component summary for the Dashboard / system UDFs, expanded into `parent.child` paths. */
export function listComponentInfo(runtime: Runtime): Array<{
  id: string;
  name: string;
  path: string;
  args: Record<string, unknown>;
  state: "active";
  httpPrefix: null;
}> {
  const result: Array<{
    id: string;
    name: string;
    path: string;
    args: Record<string, unknown>;
    state: "active";
    httpPrefix: null;
  }> = [];

  const walk = (owner: Runtime, prefix: string): void => {
    for (const [name, child] of owner.components) {
      const path = prefix ? `${prefix}.${name}` : name;
      result.push({
        id: path,
        name,
        path,
        args: {},
        state: "active",
        httpPrefix: null,
      });
      walk(child, path);
    }
  };

  walk(runtime, "");
  return result;
}
