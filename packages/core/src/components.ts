import { ScopedDocumentStore, type DocumentStore } from "./database.ts";
import { readSchema, type SchemaInfo, type TableInfo } from "./schema.ts";
import { Runtime, type RuntimeOptions } from "./runtime.ts";

/**
 * ============================================================================
 * Convex Components（运行时组合）
 * ============================================================================
 *
 * Convex 的 component 在构建期由 CLI 分析 `convex.config.ts` 并生成组件路径。
 * Vultro 这里提供一个运行时组合入口：
 *
 * ```ts
 * createRuntime({
 *   schema,
 *   modules: { messages },
 *   components: {
 *     counter: {
 *       schema: counterSchema,
 *       modules: { counter: counterFns },
 *       // 组件也可以继续 mount 子组件；运行时会形成 parent.child 的路径。
 *       components: {
 *         notes: { schema: notesSchema, modules: { notes: notesFns } },
 *       },
 *     },
 *   },
 * });
 * ```
 *
 * 每个 component 拥有独立的 schema/表命名空间和函数注册表，但共享：
 * - 同一个 Durable Object SQLite；
 * - 同一把事务锁和提交版本号；
 * - 同一个 `onCommit` 同步通知。
 *
 * 表在底层使用 `<component path>/<table>` 作为物理表名（嵌套时是
 * `parent/child/table`），组件函数里的 `ctx.db.query("items")` 会通过
 * ScopedDocumentStore 自动映射，因此用户代码仍然是标准的 Convex 写法。
 *
 * 组件路径统一使用 `.` 分隔（`parent.child`），因为 Convex 客户端、官方
 * dashboard 和 `componentPath` 都使用这个形式；SQLite 物理表名则使用 `/`
 * 分隔，避免和函数模块路径混淆。
 */

export interface ComponentDefinitionInput {
  /** 组件的 `defineSchema()`；可以省略表示没有表。 */
  schema?: unknown;
  /** 组件模块映射，键名和用户函数路径规则与 app 相同。 */
  modules: Record<string, unknown>;
  /** 组件继续 mount 的子组件（递归）。 */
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
 * 组件构建计划：把用户传入的嵌套定义展开成带完整路径的树。
 *
 * `path` 用于运行时 / Dashboard / `componentPath`（`parent.child`）；
 * `prefix` 用于 SQLite 表名和 ScopedDocumentStore（`parent/child`）。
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
 * 创建带有 components 的运行时图。
 *
 * 没有 components 时行为与 `new Runtime(options)` 完全一致；有 components
 * 时先创建合并了 app 与所有层级组件表的 DocumentStore，再递归创建父
 * Runtime 和每个组件子 Runtime。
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
   * 递归创建组件 Runtime。
   *
   * 子 Runtime 的 store 使用完整前缀（`parent/child`），namespace 使用完整
   * 路径（`parent.child`），这样 storage / scheduler / cron 的隔离标识和
   * Dashboard 的 `componentId` 保持完全一致。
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
      // 组件既需要自己的 namespace，也需要回到顶层解析函数句柄。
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
      // storage 工厂按 namespace 创建实例；组件会得到独立的元数据视图。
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

/** Dashboard / 系统 UDF 用的组件摘要；递归展开为 `parent.child` 路径。 */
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
