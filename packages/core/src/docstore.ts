/**
 * ============================================================================
 * 文档存储后端接口
 * ============================================================================
 *
 * 每种文档存储后端一个包，每个包导出一个实现 `DocStoreBackend` 的对象：
 *
 * - `@vultro/docstore-sqlite` → `sqliteStore()`
 * - `@vultro/docstore-d1` → `d1Store()`
 * - `@vultro/docstore-postgres` → `pgStore()`
 * - `@vultro/docstore-mysql` → `mysqlStore()`
 *
 * 接口同时包含元数据（name / runtimes / 序列化信息）和 `create()` 方法；
 * 具体用哪个驱动、如何构造 `DocumentStore` 由各后端包实现。Runtime 只负责
 * 提供 `DocStoreContext`，不再硬编码后端分支。
 */

import type { DocumentStore } from "./document-store.ts";
import type { D1DatabaseLike } from "./d1.ts";
import type { SchemaInfo } from "./schema.ts";
import type { SqlExecutor } from "./sql.ts";

/** Postgres client 的最小结构类型（`pg` / `postgres` 都兼容）。 */
export interface PostgresClientLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
  transaction?<T>(callback: (client: PostgresClientLike) => Promise<T>): Promise<T>;
}

/** MySQL / TiDB client 的最小结构类型（`mysql2` 兼容）。 */
export interface MysqlClientLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ):
    | Promise<{ rows?: T[]; affectedRows?: number; insertId?: number }>
    | Promise<[T[], unknown]>;
  transaction?<T>(callback: (client: MysqlClientLike) => Promise<T>): Promise<T>;
}

/** 文档存储后端类型。 */
export type DocStoreKind = "sqlite" | "d1" | "postgres" | "mysql";

/** 支持文档存储后端的运行时。 */
export type DocStoreRuntime = "cloudflare" | "cloud" | "bun" | "node";

/**
 * Runtime 创建文档存储时提供的上下文。
 *
 * 同步 SQL 与异步 SQL 二选一；外部数据库的 client 由平台适配层注入。
 */
export interface DocStoreContext {
  schema: SchemaInfo;
  /** DO SQLite / 原生 SQLite 的同步执行器。 */
  sql?: SqlExecutor;
  /** D1 / 异步 SQL 适配器（Bun / Node 的本地 SQLite 也走这里）。 */
  d1?: D1DatabaseLike;
  /** Postgres client（`pg`）。 */
  postgres?: PostgresClientLike;
  /** MySQL client（`mysql2`）。 */
  mysql?: MysqlClientLike;
}

/**
 * 后端实现注册表。
 *
 * 配置阶段只需要纯选择器（不能 import core 的运行时类，否则 Node 的
 * strip-only TS 加载器会解析到 parameter property）；真正的 `create` 实现
 * 由各包的 `./runtime` 子路径在生成入口加载时注册。
 */
export type DocStoreCreator = (
  runtime: DocStoreRuntime,
  context: DocStoreContext,
) => DocumentStore;

/** 异步数据库适配器（Postgres / MySQL → D1DatabaseLike）。 */
export type DocStoreDatabaseCreator = (
  runtime: DocStoreRuntime,
  context: DocStoreDatabaseContext,
) => D1DatabaseLike;

/** 创建数据库适配器时的上下文。 */
export interface DocStoreDatabaseContext {
  postgres?: PostgresClientLike;
  mysql?: MysqlClientLike;
}

const docStoreCreators = new Map<DocStoreKind, DocStoreCreator>();
const docStoreDatabaseCreators = new Map<DocStoreKind, DocStoreDatabaseCreator>();

/** 注册后端实现；由各 `@vultro/docstore-*` 包的 `./runtime` 调用。 */
export function registerDocStore(name: DocStoreKind, create: DocStoreCreator): void {
  docStoreCreators.set(name, create);
}

/** 注册异步数据库适配器；Postgres / MySQL 包使用。 */
export function registerDocStoreDatabase(
  name: DocStoreKind,
  create: DocStoreDatabaseCreator,
): void {
  docStoreDatabaseCreators.set(name, create);
}

/** 选择器在运行时调用；未注册时给出明确错误。 */
export function resolveDocStoreCreator(name: DocStoreKind): DocStoreCreator {
  const create = docStoreCreators.get(name);
  if (!create) {
    throw new Error(
      `Document store backend "${name}" is not registered; import its "/runtime" subpath in the generated entry`,
    );
  }
  return create;
}

/** 解析数据库适配器；未注册时返回 undefined，由调用方决定回退。 */
export function resolveDocStoreDatabaseCreator(
  name: DocStoreKind,
): DocStoreDatabaseCreator | undefined {
  return docStoreDatabaseCreators.get(name);
}

/** 文档存储后端选择器 + 工厂。 */
export interface DocStoreBackend {
  readonly name: DocStoreKind;
  /** 支持该后端的运行时列表；配置不匹配时在启动 / 打包阶段报错。 */
  readonly runtimes: readonly DocStoreRuntime[];
  /** 导出选择器的包名；生成入口据此 import。 */
  readonly module: string;
  /** 选择器导出名（例如 `pgStore`）。 */
  readonly exportName: string;
  /** 可序列化选项（绑定名 / 环境变量名），不包含连接串或密码。 */
  readonly options?: Record<string, unknown>;
  /**
   * 按运行时上下文创建实际的 DocumentStore。
   *
   * 第一个参数是当前运行时，便于同一后端在不同平台上选择实现 / 校验。
   */
  create(runtime: DocStoreRuntime, context: DocStoreContext): DocumentStore;
  /**
   * 可选的异步数据库适配器；Postgres / MySQL 用它把外部 client 包装成
   * 运行时内部服务（storage / scheduler）使用的 `D1DatabaseLike`。
   */
  createDatabase?(
    runtime: DocStoreRuntime,
    context: DocStoreDatabaseContext,
  ): D1DatabaseLike;
}
