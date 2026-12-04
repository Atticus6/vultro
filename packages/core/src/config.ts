import { relative, resolve, sep } from "node:path";
import type { DocStoreBackend } from "./docstore.ts";
import type { StorageBackend } from "./storage/factory.ts";

/**
 * ============================================================================
 * vultro.config.ts 的 defineConfig
 * ============================================================================
 *
 * 一份应用配置可以描述多个运行时：
 *
 * ```ts
 * export default defineConfig({
 *   convexDir: "convex",
 *   runtime: "bun",
 *   bun: { port: 3000 },
 *   cloudflare: { worker: { ... } },
 * });
 * ```
 *
 * - `runtime` 选择当前部署真正使用的运行时；
 * - `prefix` 是两种运行时共享的 API 路由前缀；
 * - `cloudflare` / `bun` 放各自平台的专属配置；
 * - 只有 `runtime: "cloudflare"` 时才会生成 wrangler 配置对象。
 *
 * Worker 入口本身不落盘：`@vultro/vite-plugin` 在编译期注入
 * `virtual:vultro/entry`，`convex/_generated/` 保持 Convex 标准结构。
 */

/** 支持的运行时。 */
export type VultroRuntime = "cloudflare" | "bun" | "node" | "cloud";

/** 生成的 Worker 入口里传给 `createRuntime` 的公共可序列化选项。 */
export interface VultroEntryOptions {
  /** API 路由前缀，例如 `"/v1"`；空串表示不加前缀。 */
  prefix?: string;
}

/**
 * 归一化后的入口选项（内部元数据）。
 *
 * `docstore` / `d1ShardCount` 只对 Cloudflare 有意义，由
 * `cloudflare.docstore` / `cloudflare.d1ShardCount` 推导，不再放在公共
 * `entry` 配置里。
 */
/** Cloudflare 内置文档存储后端（外部 SQL 由 docstore 包提供）。 */
export type VultroCloudflareDocstore = "sqlite" | "d1" | "sharded" | "mysql";

export interface ResolvedEntryOptions extends VultroEntryOptions {
  docstore?: VultroCloudflareDocstore | "postgres";
  d1ShardCount?: number;
  /**
   * 配置层选择的文件存储后端（`storage: s3Storage()` 等）。
   *
   * 只保存模块 / 导出名 / 可序列化选项，生成的入口据此 import 对应包；
   * 未配置时由运行时使用默认值（CF: R2，Bun/Node: 本地文件夹）。
   */
  storage?: StorageBackend;
}

/**
 * 把 API 前缀归一化成 `"/v1"` 形态；空串表示挂载在根。
 *
 * 配置允许用户写 `"v1"`、`"/v1"`、`"v1/"`、`"/v1/"` 等写法。归一化后
 * 再传给生成入口 / wrangler `run_worker_first` / dev 代理，避免各消费方
 * 自行处理斜杠时拼出 `v1/api/*`（缺前导斜杠，wrangler 不匹配）或
 * `//api/*`（重复斜杠）这类无效路由。
 */
export function normalizeRoutePrefix(prefix?: string): string {
  const trimmed = (prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/**
 * 校验配置里选择的后端是否适用于当前运行时。
 *
 * 这一步发生在 `resolveVultroConfig()`——dev server 启动和 `vite build`
 * 都会经过它，因此错误配置会在启动 / 打包阶段直接失败，而不是等请求进来
 * 才发现（例如 Cloudflare 上误用依赖 `node:fs` 的本地文件夹后端）。
 */
function assertBackendRuntimes(
  field: "storage" | "docStore",
  backend: { name?: string; runtimes?: readonly string[]; module?: string },
  runtime: VultroRuntime,
): void {
  if (!backend.name) {
    throw new Error(`${field} 后端缺少 name，无法判断可用运行时。`);
  }
  if (!Array.isArray(backend.runtimes) || backend.runtimes.length === 0) {
    throw new Error(
      `${field} 后端 "${backend.name}" 缺少 runtimes；请在包内声明支持的运行时列表。`,
    );
  }
  if (!backend.runtimes.includes(runtime)) {
    const module = backend.module ? `（${backend.module}）` : "";
    throw new Error(
      `${field} 后端 "${backend.name}"${module} 不支持 runtime "${runtime}"；可用运行时：${backend.runtimes.join(", ")}。`,
    );
  }
}

/** D1 绑定配置。 */
export interface VultroD1Options {
  name: string;
  /** sharded 模式的 shard 数量；0 / 省略表示单库。 */
  shards?: number;
  /** 每个 shard 的数据库名称；省略时使用 `${name}-shard-${i}`。 */
  shardNames?: string[];
  /** 部署用的 database_id；本地开发可保留占位值。 */
  databaseId?: string;
}

/** Cloudflare 平台共享字段。 */
interface VultroCloudflareCommon {
  /**
   * Cloudflare account id。
   *
   * 写到 wrangler 配置的 `account_id`，`wrangler deploy` 会直接使用；
   * 不配置时 wrangler 会读取 `CLOUDFLARE_ACCOUNT_ID` 环境变量。
   */
  accountId?: string;
  /** 基础 Worker 配置：name / compatibilityDate / assets / placement / triggers 等。 */
  worker: {
    /** Worker 名称；DO binding 的 `worker` 字段也会用它。 */
    name: string;
    /** 兼容性日期，例如 `"2026-11-23"`。 */
    compatibilityDate: string;
    /** 额外 compatibility flags；`nodejs_compat` 会自动加上。 */
    compatibilityFlags?: string[];
    /** 静态资源与 SPA 回退；使用 wrangler 的 snake_case 字段。 */
    assets?: Record<string, unknown>;
    /** Smart Placement 等；透传给 wrangler。 */
    placement?: Record<string, unknown>;
    /** 其它 wrangler Worker 字段（triggers / limits / observability ...）。 */
    [key: string]: unknown;
  };
  /** sharded docstore 的 shard 数量；通常由 `d1.shards` 推导。 */
  d1ShardCount?: number;
  /**
   * 文件存储后端；每种后端一个独立包，例如：
   *
   * ```ts
   * import { r2Storage } from "@vultro/storage-r2";
   * cloudflare: { storage: r2Storage() }
   * ```
   *
   * 省略时 CF 默认使用 R2（未绑定 R2 则回退 DO SQLite base64）。
   */
  storage?: StorageBackend;
  /**
   * 文档存储后端；每种后端一个独立包，例如：
   *
   * ```ts
   * import { pgStore } from "@vultro/docstore-postgres";
   * cloudflare: { docStore: pgStore() }
   * ```
   *
   * 与 `docstore` 字符串二选一；同时配置会报错。
   */
  docStore?: DocStoreBackend;
  /** R2 文件存储；传字符串等价于 `{ name }`。 */
  r2?: { name: string } | string | false;
  /**
   * MySQL 连接串的环境变量名（secret），默认 `VULTRO_MYSQL_URL`。
   *
   * 只声明变量名，值由 `wrangler secret put VULTRO_MYSQL_URL` 注入。
   */
  mysql?: { urlVar?: string } | boolean;
  /** 同步分片配置；写入 `VULTRO_SYNC_SHARDS` / `VULTRO_SYNC_REGIONS`。 */
  sync?: { shards?: number; regions?: string };
  /**
   * 额外文本变量，写入 wrangler `vars`。
   *
   * 这里**只放非敏感值**。密钥（API token、admin key 等）不要写进配置：
   * 本地用 `.dev.vars`，生产用 `wrangler secret put`。
   */
  env?: Record<string, string | number | boolean>;
  /** Vectorize 索引绑定；省略 / `false` 表示不声明。 */
  vectorize?: { index: string; binding?: string } | false;
  /**
   * 自定义 framework 入口（相对 root，例如 `"src/index.ts"`）。
   *
   * 配置后框架仍然生成并持有 Worker 主入口（导出 DO 类并组合默认导出）：
   * `prefix` 下的请求通过精确的 `assets.run_worker_first` 路由优先交给
   * Vultro 运行时，其余请求保持 assets-first——命中静态资源时由
   * Cloudflare Assets 直接返回，只有未命中的请求才进入这个入口的
   * default export（`{ fetch }`）。需要自行读取静态资源时可调用
   * `env.ASSETS.fetch()`；注意已被 Assets 直接返回的请求无法被入口拦截。
   *
   * **必须同时配置非空顶层 `prefix`**：框架用它划分 Vultro API 与自定义
   * 入口的路由边界，`"/"` 或空串无法无歧义地拆分路由。
   */
  frameworkEntry?: string;
}

/**
 * Cloudflare 专属配置。
 *
 * 类型层面约束：`docstore: "d1" | "sharded"` 时必须同时配置 `d1`；
 * 省略 `docstore`（默认 `"sqlite"`）时可以不声明 D1 绑定。
 */
export type VultroCloudflareOptions = VultroCloudflareCommon &
  (
    | {
        /** 默认 `"sqlite"`：文档存在 Durable Object SQLite。 */
        docstore?: "sqlite";
        /** D1 绑定；`false` 表示不声明。 */
        d1?: VultroD1Options | false;
      }
    | {
        /** 文档直连 D1 / 分片 D1；必须同时提供 `d1`。 */
        docstore: "d1" | "sharded";
        d1: VultroD1Options;
      }
    | {
        /** 文档存到外部 MySQL；连接串由 `mysql` secret 提供。 */
        docstore: "mysql";
        mysql?: { urlVar?: string } | boolean;
      }
  );

/** Bun 专属配置。 */
export interface VultroBunOptions {
  /** HTTP 端口，默认 3000。 */
  port?: number;
  /** 监听地址，默认 `0.0.0.0`。 */
  hostname?: string;
  /** 数据目录（SQLite + 文件字节），默认 `"<app>/.vultro"`。 */
  dataDir?: string;
}

/** Cloud（基于 `workerd` 的极简自托管运行时）专属配置。 */
export interface VultroCloudOptions {
  /** HTTP 端口（生产服务与 dev 预览端口），默认 8790。 */
  port?: number;
  /** 监听地址，默认 `127.0.0.1`。 */
  hostname?: string;
  /** 数据目录（DO SQLite 与 R2 本地磁盘），默认 `"<app>/.vultro"`。 */
  dataDir?: string;
  /** 可选自定义 `workerd` 可执行文件路径，覆盖内置 `workerd` 包。 */
  workerdBin?: string;
  /** 是否启用本地 R2（`workerd` `ClusterBucket`），默认 `true`。 */
  r2?: boolean;
  /** `workerd` compatibilityDate，默认 `"2026-11-29"`。 */
  compatibilityDate?: string;
  /** 额外非敏感环境变量（注入 Worker `env`）。 */
  env?: Record<string, string | number | boolean>;
}

/**
 * 用户配置（`vultro.config.ts` 的输入）。
 *
 * 参考 Nitro 的 `NitroConfig`：这里只描述**用户意图**，允许省略；默认值、
 * 平台预设和路径归一化由 `resolveVultroConfig()` 的 resolver 链完成。
 */
export interface VultroConfig {
  /** 项目根目录；默认 `process.cwd()`。 */
  root?: string;
  /** `convex/` 相对 root 的路径，默认 `"convex"`。 */
  convexDir?: string;
  /** 当前部署使用的运行时；省略时默认 `"node"`。 */
  runtime?: VultroRuntime;
  /** API 路由前缀，例如 `"/v1"`；空串表示不加前缀。两种运行时通用。 */
  prefix?: string;
  /**
   * 自定义入口文件（相对 root）。
   *
   * 省略时由 Vite 插件在编译期注入虚拟入口。
   */
  entry?: string;
  /** Cloudflare 配置；`runtime: "cloudflare"` 时必填 `worker`。 */
  cloudflare?: VultroCloudflareOptions;
  /** Bun 配置；`runtime: "bun"` 时可选。 */
  bun?: VultroBunOptions;
  /** Node 配置；字段与 Bun 相同（端口 / 监听地址 / 数据目录）。 */
  node?: VultroBunOptions;
  /** Cloud 配置（基于 workerd）；`runtime: "cloud"` 时可选。 */
  cloud?: VultroCloudOptions;
}

/**
 * 生成入口的虚拟模块 id。
 *
 * `_generated/` 保持 Convex 标准产物（api / dataModel / server / components），
 * Worker 入口不落盘，由 `@vultro/vite-plugin` 在 `resolveId` / `load` 时注入。
 */
export const VIRTUAL_ENTRY_ID = "virtual:vultro/entry";

/** 解析后的 Bun / Node 配置（带默认值）。 */
export interface ResolvedBunConfig {
  port: number;
  hostname: string;
  dataDir: string;
}

/** Node 的解析结果与 Bun 结构一致。 */
export type ResolvedNodeConfig = ResolvedBunConfig;

/** 解析后的 Cloud（workerd）配置（带默认值）。 */
export interface ResolvedCloudConfig {
  port: number;
  hostname: string;
  dataDir: string;
  workerdBin?: string;
  r2: boolean;
  compatibilityDate: string;
  env: Record<string, string>;
}

/** wrangler 配置的最小子集；其它字段原样透传。 */
export interface WranglerConfig {
  $schema?: string;
  name: string;
  /** Cloudflare account id（对应 wrangler 的 `account_id`）。 */
  account_id?: string;
  compatibility_date: string;
  compatibility_flags?: string[];
  main: string;
  assets?: Record<string, unknown>;
  placement?: Record<string, unknown>;
  durable_objects?: {
    bindings: Array<{ name: string; class_name: string }>;
  };
  migrations?: Array<{ tag: string; new_sqlite_classes: string[] }>;
  d1_databases?: Array<{
    binding: string;
    database_name: string;
    database_id: string;
  }>;
  r2_buckets?: Array<{ binding: string; bucket_name: string }>;
  vectorize?: Array<{ binding: string; index_name: string }>;
  vars?: Record<string, string>;
  [key: string]: unknown;
}

/**
 * 挂在配置对象上的元数据键。
 *
 * 用**不可枚举**属性挂载，避免它被 JSON 序列化 / spread 带进其它工具；
 * Vite 插件按这个字符串键读取 `convexDir` / 入口路径即可。
 */
export const VULTRO_CONFIG_METADATA_KEY = "__vultro";

/** 配置对象上挂载的元数据。 */
export interface VultroConfigMetadata {
  /** 项目根目录（绝对路径）。 */
  rootDir: string;
  /** `convex/` 目录（绝对路径）。 */
  convexDir: string;
  /** 当前运行时。 */
  runtime: VultroRuntime;
  /** 实际使用的 Worker 入口：生成入口时为虚拟模块 id，否则是绝对路径。 */
  entryPath: string;
  /** 生成入口时传给 `createRuntime` 的选项；自定义入口时为 undefined。 */
  entryOptions: ResolvedEntryOptions | undefined;
  /** 入口是否由 Vite 插件在编译期注入（false 表示用户自定义入口）。 */
  generatedEntry: boolean;
  /** `runtime: "bun"` 时的解析结果（端口 / 监听地址 / 数据目录）。 */
  bun?: ResolvedBunConfig;
  /** `runtime: "node"` 时的解析结果（端口 / 监听地址 / 数据目录）。 */
  node?: ResolvedNodeConfig;
  /** `runtime: "cloud"` 时的解析结果（workerd 监听 / 存储 / 环境变量）。 */
  cloud?: ResolvedCloudConfig;
  /** 启动横幅 / agent 状态展示的存储后端名（含运行时默认值）。 */
  storageName?: string;
  /** 启动横幅 / agent 状态展示的文档存储后端名（含默认值）。 */
  docStoreName?: string;
  /**
   * `cloudflare.frameworkEntry` 的解析结果（绝对路径）。
   *
   * 存在时框架生成的主入口会把它组合进来：`prefix` 下的请求交给
   * Vultro 运行时，其余请求转发给这个入口的 default export。
   */
  frameworkEntry?: string;
}

/** 归一化后的配置（对应 Nitro 的 `NitroOptions`）。 */
export interface VultroOptions {
  /** 当前运行时。 */
  runtime: VultroRuntime;
  /** `convex/` 绝对路径。 */
  convexDir: string;
  /** 项目根目录。 */
  rootDir: string;
  /** 自定义入口路径（原样返回，便于工具读取）。 */
  entry: string | undefined;
  /** `runtime: "cloudflare"` 时的 wrangler 配置对象。 */
  wrangler?: WranglerConfig;
  /** `runtime: "bun"` 时的解析结果。 */
  bun?: ResolvedBunConfig;
  /** `runtime: "node"` 时的解析结果。 */
  node?: ResolvedNodeConfig;
  /** `runtime: "cloud"` 时的解析结果。 */
  cloud?: ResolvedCloudConfig;
  /** 挂在对象上的项目结构元数据（不可枚举）。 */
  [VULTRO_CONFIG_METADATA_KEY]?: VultroConfigMetadata;
}

/** 兼容别名：旧代码用 `VultroResolvedConfig` 指代归一化结果。 */
export type VultroResolvedConfig = VultroOptions;

/** 读取 `defineConfig` 挂载的元数据；不是 Vultro 配置时返回 undefined。 */
export function readVultroConfigMetadata(
  config: unknown,
): VultroConfigMetadata | undefined {
  if (!config || typeof config !== "object") return undefined;
  const value = (config as Record<string, unknown>)[VULTRO_CONFIG_METADATA_KEY];
  if (!value || typeof value !== "object") return undefined;
  return value as VultroConfigMetadata;
}

/**
 * 声明 Vultro 应用配置。
 *
 * ```ts
 * export default defineConfig({
 *   convexDir: "convex",
 *   runtime: "cloudflare",
 *   prefix: "/v1",
 *   cloudflare: {
 *     docstore: "d1",
 *     worker: { name: "play", compatibilityDate: "2026-11-23" },
 *     d1: { name: "vultro-play" },
 *     r2: { name: "vultro-play-storage" },
 *   },
 * });
 * ```
 */
export function defineConfig(config: VultroConfig): VultroConfig {
  // 与 Nitro 的 `defineConfig` 一样，只做类型收窄；默认值 / 平台预设 / 路径
  // 归一化都交给 `resolveVultroConfig()`，避免配置文件求值时产生副作用。
  return config;
}

/**
 * 归一化用户配置：默认值 → 运行时预设 → 入口 / 路径 → 平台配置。
 *
 * 对应 Nitro 的 `loadOptions()` + 一组 `resolve*Options()` resolver：
 * - `resolveRuntime`：默认 `"node"`；
 * - `resolvePaths`：rootDir / convexDir；
 * - `resolveEntry`：虚拟入口或自定义入口；
 * - `resolveCloudflare` / `resolveBun`：只解析当前 runtime 的分支。
 */
export function resolveVultroConfig(config: VultroConfig): VultroOptions {
  const options: VultroConfig = { runtime: "node", ...config };
  const runtime = options.runtime ?? "node";
  const rootDir = resolve(options.root ?? process.cwd());
  const convexDir = resolve(rootDir, options.convexDir ?? "convex");
  // 统一在解析阶段归一化一次，后续所有消费方（生成入口、wrangler 路由、
  // dev 代理）拿到的是同一个 `"/v1"` 形态。
  const canonicalPrefix = normalizeRoutePrefix(options.prefix);
  const customEntry = options.entry;
  const generatedEntry = customEntry === undefined;
  const entrySpecifier =
    customEntry === undefined
      ? VIRTUAL_ENTRY_ID
      : `./${toPosix(relative(rootDir, resolve(rootDir, customEntry)))}`;
  const entryPath =
    customEntry === undefined ? entrySpecifier : resolve(rootDir, customEntry);

  const cloudflare = runtime === "cloudflare" ? options.cloudflare : undefined;
  // 后端包的选择器：cloudflare 专属字段优先，其次顶层（Bun / Node 复用）。
  const storageBackend = (cloudflare as { storage?: StorageBackend } | undefined)
    ?.storage;
  const docStoreBackend = (cloudflare as { docStore?: DocStoreBackend } | undefined)
    ?.docStore;
  if (storageBackend) {
    assertBackendRuntimes("storage", storageBackend, runtime);
    if (!storageBackend.module || !storageBackend.exportName) {
      throw new Error(
        `storage 后端 "${storageBackend.name}" 缺少 module / exportName；请使用后端包导出的选择器（如 r2Storage()）。`,
      );
    }
  }
  if (docStoreBackend) {
    assertBackendRuntimes("docStore", docStoreBackend, runtime);
  }
  if (docStoreBackend && (cloudflare as { docstore?: string } | undefined)?.docstore) {
    throw new Error(
      "cloudflare.docStore 与 cloudflare.docstore 不能同时配置：前者是后端包选择器，后者是字符串简写。",
    );
  }
  if (cloudflare) {
    const docstore =
      docStoreBackend?.name ?? (cloudflare as { docstore?: string }).docstore;
    const d1 = (cloudflare as { d1?: unknown }).d1;
    const mysql = (cloudflare as { mysql?: unknown }).mysql;
    if ((docstore === "d1" || docstore === "sharded") && !d1) {
      throw new Error(`cloudflare.docstore: "${docstore}" 需要同时配置 cloudflare.d1。`);
    }
    if (
      docstore === "sharded" &&
      d1 &&
      typeof d1 === "object" &&
      !(d1 as { shards?: number }).shards
    ) {
      throw new Error('cloudflare.docstore: "sharded" 需要 cloudflare.d1.shards > 0。');
    }
    // 外部 MySQL 必须显式声明连接串变量名，否则运行时会静默回退。
    if (docstore === "mysql" && !mysql) {
      throw new Error('cloudflare.docstore: "mysql" 需要 cloudflare.mysql。');
    }
    // frameworkEntry 组合模式必须用顶层 prefix 划分路由边界：prefix 下的
    // 请求交给 Vultro 运行时，其余交给自定义入口。没有前缀时无法无歧义
    // 地拆分路由（自定义 API 的路径与 Vultro 的 /api/* 可能冲突）。
    if ((cloudflare as { frameworkEntry?: string }).frameworkEntry) {
      // 归一化后（见 canonicalPrefix）必须非空：运行时会把 `/v1`、`v1/`、
      // `/v1/` 都视为同一挂载点，而 `/` 归一化后是空串。若允许 `/`，生成的
      // 分发器会拼出 `//` 前缀，导致 `/api/*` 等 Vultro 路径全部落到自定义
      // 入口。只有非空前缀才能无歧义地划分路由边界。
      if (!canonicalPrefix) {
        throw new Error(
          'cloudflare.frameworkEntry 需要同时配置非空顶层 prefix（例如 "/v1"）：框架用它划分 Vultro API 与自定义入口的路由边界，"/" 或空串会让 Vultro 路由无法匹配。',
        );
      }
      if (options.entry) {
        throw new Error(
          "cloudflare.frameworkEntry 与顶层 entry 不能同时配置：前者由框架组合入口，后者完全接管 Worker 主入口。",
        );
      }
    }
  }
  const entryOptions: ResolvedEntryOptions | undefined = generatedEntry
    ? {
        ...(canonicalPrefix ? { prefix: canonicalPrefix } : {}),
        ...(storageBackend ? { storage: storageBackend } : {}),
        ...(docStoreBackend ? { docStore: docStoreBackend } : {}),
        ...(cloudflare
          ? {
              docstore:
                docStoreBackend?.name ??
                (cloudflare as { docstore?: VultroCloudflareDocstore }).docstore ??
                "sqlite",
              ...(cloudflare.d1ShardCount !== undefined
                ? { d1ShardCount: cloudflare.d1ShardCount }
                : {}),
            }
          : {}),
      }
    : undefined;

  const resolved: VultroOptions = {
    runtime,
    rootDir,
    convexDir,
    entry: options.entry,
  };

  if (runtime === "cloudflare") {
    if (!options.cloudflare) {
      throw new Error('runtime: "cloudflare" 时必须提供 `cloudflare.worker` 配置。');
    }
    // 后端包选择器（pgStore() 等）在写 wrangler 配置前归一成 docstore
    // 字符串，后续 D1 绑定生成逻辑与旧配置完全共用。
    const cloudflareForWrangler = docStoreBackend
      ? ({
          ...options.cloudflare,
          docstore: docStoreBackend.name,
        } as VultroCloudflareOptions)
      : options.cloudflare;
    resolved.wrangler = buildWranglerConfig(
      cloudflareForWrangler,
      rootDir,
      entrySpecifier,
    );
  } else if (runtime === "bun") {
    resolved.bun = resolveBunConfig(options.bun, rootDir);
  } else if (runtime === "cloud") {
    resolved.cloud = resolveCloudConfig(options.cloud, rootDir);
  } else {
    resolved.node = resolveBunConfig(options.node, rootDir);
  }

  // 启动横幅 / agent 状态用的后端名：显式选择优先，否则展示运行时默认值。
  const storageName =
    storageBackend?.name ??
    (runtime === "cloudflare"
      ? cloudflare?.r2 === false
        ? "sqlite"
        : "r2"
      : runtime === "cloud"
        ? options.cloud?.r2 === false
          ? "sqlite"
          : "r2"
        : "local");
  const docStoreName =
    docStoreBackend?.name ??
    (cloudflare as { docstore?: string } | undefined)?.docstore ??
    "sqlite";
  const metadata: VultroConfigMetadata = {
    rootDir,
    convexDir,
    runtime,
    entryPath,
    entryOptions,
    generatedEntry,
    storageName,
    docStoreName,
    ...(resolved.bun ? { bun: resolved.bun } : {}),
    ...(resolved.node ? { node: resolved.node } : {}),
    ...(resolved.cloud ? { cloud: resolved.cloud } : {}),
    // frameworkEntry 只在 cloudflare + 组合模式下存在；解析成绝对路径，
    // vite 插件生成入口时按 root 相对引用。
    ...(runtime === "cloudflare" && options.cloudflare?.frameworkEntry
      ? { frameworkEntry: resolve(rootDir, options.cloudflare.frameworkEntry) }
      : {}),
  };
  Object.defineProperty(resolved, VULTRO_CONFIG_METADATA_KEY, {
    value: metadata,
    enumerable: false,
    configurable: true,
  });

  return resolved;
}

/** 解析 Bun 配置的默认值。 */
function resolveBunConfig(
  options: VultroBunOptions | undefined,
  rootDir: string,
): ResolvedBunConfig {
  return {
    port: options?.port ?? 3000,
    hostname: options?.hostname ?? "0.0.0.0",
    dataDir: resolve(rootDir, options?.dataDir ?? ".vultro"),
  };
}

/** 解析 Cloud（workerd）配置的默认值。 */
function resolveCloudConfig(
  options: VultroCloudOptions | undefined,
  rootDir: string,
): ResolvedCloudConfig {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options?.env ?? {})) {
    env[key] = String(value);
  }
  return {
    port: options?.port ?? 8790,
    hostname: options?.hostname ?? "127.0.0.1",
    dataDir: resolve(rootDir, options?.dataDir ?? ".vultro"),
    ...(options?.workerdBin ? { workerdBin: resolve(rootDir, options.workerdBin) } : {}),
    r2: options?.r2 ?? true,
    compatibilityDate: options?.compatibilityDate ?? "2026-11-29",
    env,
  };
}

/** 合并 compatibility flags，保证 `nodejs_compat` 始终存在且不重复。 */
function mergeFlags(extra: string[] | undefined): string[] {
  return [...new Set(["nodejs_compat", ...(extra ?? [])])];
}

/** 把 Cloudflare 配置翻译成 wrangler 配置对象。 */
function buildWranglerConfig(
  options: VultroCloudflareOptions,
  rootDir: string,
  entrySpecifier: string,
): WranglerConfig {
  const name = options.worker.name;
  const vars: Record<string, string> = {};
  // d1 只存在于部分联合分支里，这里统一窄化后再读，避免每个分支都写一遍。
  const d1Config = (options as { d1?: VultroD1Options | false }).d1;

  if (d1Config) {
    const shards = d1Config.shards ?? 0;
    vars.VULTRO_D1_SHARD_COUNT = String(shards);
  }

  // 外部 SQL 的 docstore 模式 + 绑定名写进 vars：生成的入口虽然会显式传
  // docstore，但自定义入口只能靠 env 判断，这里保持一致。只写名字，绝不写连接串。
  const docstore = (options as { docstore?: string }).docstore;
  const mysql = (options as { mysql?: { urlVar?: string } | boolean }).mysql;
  const usesMysql = docstore === "mysql" || Boolean(mysql);
  if (usesMysql) vars.VULTRO_DOCSTORE = "mysql";
  // 只有真的用 secret 变量时才写变量名。
  if (usesMysql && mysql) {
    vars.VULTRO_MYSQL_URL_VAR =
      (typeof mysql === "object" && mysql.urlVar) || "VULTRO_MYSQL_URL";
  }
  if (options.sync?.shards !== undefined) {
    vars.VULTRO_SYNC_SHARDS = String(options.sync.shards);
  }
  if (options.sync?.regions) {
    vars.VULTRO_SYNC_REGIONS = options.sync.regions;
  }
  // 用户变量最后写入：允许覆盖 VULTRO_* 的默认文本值。
  for (const [key, value] of Object.entries(options.env ?? {})) {
    vars[key] = String(value);
  }

  const d1Databases: NonNullable<WranglerConfig["d1_databases"]> = [];
  if (d1Config) {
    const shards = d1Config.shards ?? 0;
    if (shards > 0) {
      for (let index = 0; index < shards; index++) {
        d1Databases.push({
          binding: `VULTRO_D1_${index}`,
          database_name:
            d1Config.shardNames?.[index] ?? `${d1Config.name}-shard-${index}`,
          database_id: d1Config.databaseId ?? "replace-with-database-id",
        });
      }
    } else {
      d1Databases.push({
        binding: "VULTRO_D1",
        database_name: d1Config.name,
        database_id: d1Config.databaseId ?? "replace-with-database-id",
      });
    }
  }

  const r2Buckets: NonNullable<WranglerConfig["r2_buckets"]> = [];
  if (options.r2) {
    r2Buckets.push({
      binding: "VULTRO_R2",
      bucket_name: typeof options.r2 === "string" ? options.r2 : options.r2.name,
    });
  }

  const vectorizeIndexes: NonNullable<WranglerConfig["vectorize"]> = options.vectorize
    ? [
        {
          binding: options.vectorize.binding ?? "VULTRO_VECTORIZE",
          index_name: options.vectorize.index,
        },
      ]
    : [];

  const {
    name: workerName,
    compatibilityDate,
    compatibilityFlags,
    assets,
    placement,
    ...rest
  } = options.worker;
  void workerName;

  return {
    $schema: "./node_modules/wrangler/config-schema.json",
    name,
    ...(options.accountId ? { account_id: options.accountId } : {}),
    compatibility_date: compatibilityDate,
    compatibility_flags: mergeFlags(compatibilityFlags),
    main: entrySpecifier,
    ...rest,
    ...(assets ? { assets } : {}),
    ...(placement ? { placement } : {}),
    durable_objects: {
      bindings: [
        { name: "VULTRO_DO", class_name: "VultroDO" },
        { name: "VULTRO_SYNC_DO", class_name: "VultroSyncDO" },
      ],
    },
    migrations: [
      {
        tag: "v1",
        new_sqlite_classes: ["VultroDO", "VultroSyncDO"],
      },
    ],
    ...(d1Databases.length > 0 ? { d1_databases: d1Databases } : {}),
    ...(r2Buckets.length > 0 ? { r2_buckets: r2Buckets } : {}),
    ...(vectorizeIndexes.length > 0 ? { vectorize: vectorizeIndexes } : {}),
    vars,
  };
}

/** 统一用 `/`，避免 Windows 下生成反斜杠路径。 */
function toPosix(path: string): string {
  return path.split(sep).join("/");
}
