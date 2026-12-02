import { relative, resolve, sep } from "node:path";

/**
 * ============================================================================
 * vultro.config.ts 的 defineConfig
 * ============================================================================
 *
 * 把应用级配置（Worker 名称、入口、存储、同步）一次性翻译成标准
 * Cloudflare 工具链需要的两份产物：
 *
 * 1. **wrangler 配置对象**：Worker 主入口、DO export / migrations、D1 / R2 /
 *    Vectorize 绑定、`vars`、compatibility flags。由 `vite.config.ts` 直接
 *    交给 `@cloudflare/vite-plugin`，**不写项目根目录文件**；构建产物里的
 *    `dist/play/wrangler.json` 才是部署使用的配置。
 * 2. **Worker 入口选项**：`entry` 里的 prefix / docstore 会作为元数据交给
 *    `@vultro/vite-plugin`，由它在编译期注入 `virtual:vultro/entry`，
 *    用户不需要再手写 `src/index.ts` 模板代码，也不会污染 `_generated/`。
 *
 * 这里**不依赖** `cf` CLI / `cf/config`：写出的就是 wrangler 原生配置，
 * 项目因此可以使用稳定的 `wrangler` + `@cloudflare/vite-plugin` 组合。
 *
 * 这个模块只用于构建期配置，不参与 Worker 运行时打包；`@vultro/cf` 的
 * 主入口（`src/index.ts`）刻意不 re-export 它。
 */

/** 生成的 Worker 入口里传给 `createRuntime` 的可序列化选项。 */
export interface VultroEntryOptions {
  /** API 路由前缀，例如 `"/v1"`；空串表示不加前缀。 */
  prefix?: string;
  /** 文档存储后端；默认由 `d1` 配置推导（配了 D1 就是 `d1`，否则 `sqlite`）。 */
  docstore?: "sqlite" | "d1" | "sharded";
  /** sharded docstore 的 shard 数量。 */
  d1ShardCount?: number;
}

/** `defineConfig` 的输入。 */
export interface VultroDefineConfigOptions {
  /** 项目根目录；默认 `process.cwd()`（Vite / wrangler 都在项目根目录执行）。 */
  root?: string;
  /** `convex/` 相对 root 的路径，默认 `"convex"`。 */
  convexDir?: string;
  /**
   * Worker 入口：
   * - 省略 / 传对象：由 Vite 插件在编译期注入虚拟入口；
   * - 传字符串：使用用户自己的入口文件（相对 root）。
   */
  entry?: VultroEntryOptions | string;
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
  /** D1 文档存储 / deployment 持久化；`false` 表示不声明 D1 绑定。 */
  d1?:
    | {
        name: string;
        /** sharded 模式的 shard 数量；0 / 省略表示单库。 */
        shards?: number;
        /** 每个 shard 的数据库名称；省略时使用 `${name}-shard-${i}`。 */
        shardNames?: string[];
        /** 部署用的 database_id；本地开发可保留占位值。 */
        databaseId?: string;
      }
    | false;
  /** R2 文件存储；传字符串等价于 `{ name }`。 */
  r2?: { name: string } | string | false;
  /** 同步分片配置；写入 `VULTRO_SYNC_SHARDS` / `VULTRO_SYNC_REGIONS`。 */
  sync?: { shards?: number; regions?: string };
  /**
   * 额外文本变量，写入 wrangler `vars`。
   *
   * 这里**只放非敏感值**。密钥（API token、admin key 等）不要写进配置：
   * 本地用 `.dev.vars`，生产用 `wrangler secret put`。
   */
  env?: Record<string, string | number | boolean>;
  /**
   * Vectorize 索引绑定；省略 / `false` 表示不声明。
   *
   * `binding` 默认 `"VULTRO_VECTORIZE"`，与运行时读取的绑定名一致。
   */
  vectorize?: { index: string; binding?: string } | false;
}

/**
 * 生成入口的虚拟模块 id。
 *
 * `_generated/` 保持 Convex 标准产物（api / dataModel / server / components），
 * Worker 入口不落盘，由 `@vultro/vite-plugin` 在 `resolveId` / `load` 时注入。
 */
export const VIRTUAL_ENTRY_ID = "virtual:vultro/entry";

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
  /** 实际使用的 Worker 入口：生成入口时为虚拟模块 id，否则是绝对路径。 */
  entryPath: string;
  /** 生成入口时传给 `createRuntime` 的选项；自定义入口时为 undefined。 */
  entryOptions: VultroEntryOptions | undefined;
  /** 入口是否由 Vite 插件在编译期注入（false 表示用户自定义入口）。 */
  generatedEntry: boolean;
}

/** `defineConfig` 的返回值。 */
export interface VultroResolvedConfig {
  /** 与写入 `wrangler.jsonc` 完全一致的对象，便于测试 / 工具读取。 */
  wrangler: WranglerConfig;
  /** 挂载在对象上的项目结构元数据（不可枚举）。 */
  [VULTRO_CONFIG_METADATA_KEY]?: VultroConfigMetadata;
}

/** wrangler 配置的最小子集；其它字段原样透传。 */
export interface WranglerConfig {
  $schema?: string;
  name: string;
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
 * // vultro.config.ts
 * export default defineConfig({
 *   worker: { name: "play", compatibilityDate: "2026-11-23" },
 *   entry: { prefix: "/v1", docstore: "d1" },
 *   d1: { name: "vultro-play" },
 *   r2: { name: "vultro-play-storage" },
 * });
 * ```
 */
export function defineConfig(options: VultroDefineConfigOptions): VultroResolvedConfig {
  const rootDir = resolve(options.root ?? process.cwd());
  const convexDirName = options.convexDir ?? "convex";
  const convexDir = resolve(rootDir, convexDirName);

  const generatedEntry = typeof options.entry !== "string";
  // 生成入口不落到磁盘：`_generated/` 只保留 Convex 标准产物（api /
  // dataModel / server / components），Worker 入口由 Vite 插件在编译期以
  // 虚拟模块注入，避免污染用户的 convex 目录。
  const entrySpecifier = generatedEntry
    ? VIRTUAL_ENTRY_ID
    : `./${toPosix(relative(rootDir, resolve(rootDir, options.entry as string)))}`;
  const entryPath = generatedEntry
    ? entrySpecifier
    : resolve(rootDir, options.entry as string);

  const entryOptions: VultroEntryOptions | undefined = generatedEntry
    ? {
        ...((options.entry as VultroEntryOptions | undefined) ?? {}),
        docstore:
          (options.entry as VultroEntryOptions | undefined)?.docstore ??
          (options.d1 ? "d1" : "sqlite"),
      }
    : undefined;

  const wrangler = buildWranglerConfig(options, rootDir, entrySpecifier);

  const config: VultroResolvedConfig = { wrangler };
  Object.defineProperty(config, VULTRO_CONFIG_METADATA_KEY, {
    value: {
      rootDir,
      convexDir,
      entryPath,
      entryOptions,
      generatedEntry,
    } satisfies VultroConfigMetadata,
    enumerable: false,
    configurable: true,
  });

  return config;
}

/** 合并 compatibility flags，保证 `nodejs_compat` 始终存在且不重复。 */
function mergeFlags(extra: string[] | undefined): string[] {
  return [...new Set(["nodejs_compat", ...(extra ?? [])])];
}

/** 把 defineConfig 选项翻译成 wrangler 配置对象。 */
function buildWranglerConfig(
  options: VultroDefineConfigOptions,
  rootDir: string,
  entrySpecifier: string,
): WranglerConfig {
  const name = options.worker.name;
  const vars: Record<string, string> = {};

  if (options.d1) {
    const shards = options.d1.shards ?? 0;
    vars.VULTRO_D1_SHARD_COUNT = String(shards);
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
  if (options.d1) {
    const shards = options.d1.shards ?? 0;
    if (shards > 0) {
      for (let index = 0; index < shards; index++) {
        d1Databases.push({
          binding: `VULTRO_D1_${index}`,
          database_name:
            options.d1.shardNames?.[index] ?? `${options.d1.name}-shard-${index}`,
          database_id: options.d1.databaseId ?? "replace-with-database-id",
        });
      }
    } else {
      d1Databases.push({
        binding: "VULTRO_D1",
        database_name: options.d1.name,
        database_id: options.d1.databaseId ?? "replace-with-database-id",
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
