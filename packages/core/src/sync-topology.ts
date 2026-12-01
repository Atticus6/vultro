/**
 * ============================================================================
 * SyncDO 分片 / 多区域拓扑工具
 * ============================================================================
 *
 * 单实例 SyncDO 会让所有 WebSocket 连接落在一个 Durable Object 上。Vultro
 * 支持把同步层拆成多个 shard：
 *
 * - Worker 根据显式 `?shard=` 或客户端 IP / User-Agent 做一致性哈希；
 * - `VultroDO` 提交后把版本号 fan-out 给所有 shard，保证跨 shard（以及
 *   跨区域部署时各个区域的 shard）都推进到同一个提交版本；
 * - shard 0 继续使用历史名称 `global`，已有单实例部署不需要迁移。
 *
 * 这里只放纯函数，Worker / VultroDO 都能复用，避免两边算法不一致。
 */

/** 默认 shard 数量；不配置时保持单实例行为。 */
export const DEFAULT_SYNC_SHARDS = 1;

/** 最多允许多少个 shard，防止错误配置产生大量 DO。 */
export const MAX_SYNC_SHARDS = 64;

/** Cloudflare Durable Object locationHint 允许的取值。 */
export const SYNC_REGION_HINTS = [
  "wnam",
  "enam",
  "sam",
  "weur",
  "eeur",
  "apac",
  "oc",
  "afr",
  "me",
] as const;

export type SyncRegionHint = (typeof SYNC_REGION_HINTS)[number];

/** countryMap / regionMap 路由配置。 */
export interface SyncRoutingConfig {
  /** ISO 国家码（如 DE）→ region hint。 */
  countryMap?: Record<string, SyncRegionHint | string>;
  /** 大洲 / colo / 自定义键 → region hint。 */
  regionMap?: Record<string, SyncRegionHint | string>;
  /** 都未命中时使用的 region。 */
  defaultRegion?: SyncRegionHint | string;
  /** 是否把 request.cf.colo 当作 region key。 */
  useColoAsRegion?: boolean;
}

/** 默认 region 亲和顺序；只在显式配置或请求 cf.continent 时使用。 */
export const DEFAULT_SYNC_REGIONS: SyncRegionHint[] = [
  "enam",
  "weur",
  "apac",
  "eeur",
];

/** 解析 `VULTRO_SYNC_REGIONS=enam,weur,...`，非法值会被忽略。 */
export function resolveSyncRegions(
  value: unknown,
  fallback: readonly SyncRegionHint[] = [],
): SyncRegionHint[] {
  const raw =
    typeof value === "string"
      ? value.split(",")
      : Array.isArray(value)
        ? value
        : undefined;
  if (!raw) return fallback.slice();
  const allowed = new Set<string>(SYNC_REGION_HINTS);
  const regions = raw
    .map((entry) => String(entry).trim().toLowerCase())
    .filter((entry): entry is SyncRegionHint => allowed.has(entry));
  return regions.length > 0 ? regions : fallback.slice();
}

/** shard 对应的 region hint；没有配置时返回 undefined。 */
export function syncShardRegion(
  regions: readonly SyncRegionHint[],
  shard: number,
): SyncRegionHint | undefined {
  return regions[shard];
}

/** Continent → region 的默认映射。 */
export function continentToRegion(
  continent: string | undefined,
): SyncRegionHint | undefined {
  switch (continent) {
    case "NA":
      return "enam";
    case "SA":
      return "sam";
    case "EU":
      return "weur";
    case "AS":
      return "apac";
    case "OC":
      return "oc";
    case "AF":
      return "afr";
    default:
      return undefined;
  }
}

function asRegion(value: unknown): SyncRegionHint | undefined {
  return typeof value === "string" &&
    (SYNC_REGION_HINTS as readonly string[]).includes(value)
    ? (value as SyncRegionHint)
    : undefined;
}

/**
 * 解析请求的 region。
 *
 * 优先级：
 * 1. `?region=` / `x-vultro-sync-region` 显式指定；
 * 2. `countryMap[request.cf.country]`；
 * 3. `regionMap[request.cf.colo]`（useColoAsRegion）或 `regionMap[continent]`；
 * 4. continent 默认映射；
 * 5. `defaultRegion`。
 */
export function resolveRequestRegion(
  request: Request,
  routing: SyncRoutingConfig = {},
): SyncRegionHint | undefined {
  const url = new URL(request.url);
  const explicit =
    url.searchParams.get("region") ??
    request.headers.get("x-vultro-sync-region");
  if (explicit) {
    const region = asRegion(explicit);
    if (region) return region;
  }
  const cf = (request as unknown as {
    cf?: { country?: string; continent?: string; colo?: string };
  }).cf;
  const country = cf?.country?.toUpperCase();
  if (country && routing.countryMap?.[country]) {
    const region = asRegion(routing.countryMap[country]);
    if (region) return region;
  }
  if (routing.useColoAsRegion && cf?.colo) {
    const region = asRegion(
      routing.regionMap?.[cf.colo.toUpperCase()] ??
        routing.regionMap?.[cf.colo],
    );
    if (region) return region;
  }
  const continent = cf?.continent?.toUpperCase();
  if (continent && routing.regionMap?.[continent]) {
    const region = asRegion(routing.regionMap[continent]);
    if (region) return region;
  }
  const byContinent = continentToRegion(continent);
  if (byContinent) return byContinent;
  return asRegion(routing.defaultRegion);
}

/** 找到第一个承载指定 region 的 shard。 */
export function shardForRegion(
  regions: readonly SyncRegionHint[],
  region: string | undefined,
  shards: number,
): number | undefined {
  if (!region) return undefined;
  const index = regions.indexOf(region as SyncRegionHint);
  return index >= 0 && index < resolveSyncShardCount(shards) ? index : undefined;
}

/**
 * 解析 shard 数量。
 *
 * 支持数字或字符串（环境变量 / text binding）；非法值回退默认值，
 * 超出范围时 clamp 到 1..MAX_SYNC_SHARDS。
 */
export function resolveSyncShardCount(value: unknown, fallback = DEFAULT_SYNC_SHARDS): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : NaN;
  if (!Number.isFinite(parsed)) {
    return Math.max(1, Math.min(Math.floor(fallback), MAX_SYNC_SHARDS));
  }
  return Math.max(1, Math.min(Math.floor(parsed), MAX_SYNC_SHARDS));
}

/**
 * shard 对应的 Durable Object 实例名。
 *
 * 0 号沿用 `global`，方便已有部署平滑升级；其余为 `sync-1`、`sync-2`...
 */
export function syncShardName(index: number): string {
  const normalized = Math.max(0, Math.floor(index));
  return normalized === 0 ? "global" : `sync-${normalized}`;
}

/** 稳定的 FNV-1a 字符串哈希，用于把客户端映射到 shard。 */
function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * 选择 WebSocket shard。
 *
 * 优先级：
 * 1. `?shard=N` 显式指定（本地调试 / 压测 / 定向连接）；
 * 2. `x-vultro-sync-shard` 请求头（反向代理或自定义路由）；
 * 3. `CF-Connecting-IP` / `X-Forwarded-For` / `User-Agent` 的一致性哈希。
 *
 * 同一客户端在同一个 shard 数量下会稳定落到同一个 shard，避免刷新页面
 * 就换 shard 导致订阅状态丢失。
 */
export function selectSyncShard(
  request: Request,
  shards: number,
  regions: readonly SyncRegionHint[] = [],
  routing: SyncRoutingConfig = {},
): number {
  const count = resolveSyncShardCount(shards);
  if (count <= 1) return 0;
  const url = new URL(request.url);
  const explicit = url.searchParams.get("shard") ?? request.headers.get("x-vultro-sync-shard");
  if (explicit !== null && explicit.trim() !== "") {
    const parsed = Number(explicit);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.min(Math.floor(parsed), count - 1));
    }
  }
  // 区域亲和：显式 region / countryMap / regionMap / continent 默认。
  const requestedRegion = resolveRequestRegion(request, routing);
  const regionalShard = shardForRegion(regions, requestedRegion ?? undefined, count);
  if (regionalShard !== undefined) return regionalShard;
  const key =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for") ??
    request.headers.get("user-agent") ??
    "anonymous";
  return hashString(key) % count;
}

/** 所有 shard 的实例名列表。 */
export function syncShardNames(shards: number): string[] {
  const count = resolveSyncShardCount(shards);
  return Array.from({ length: count }, (_, index) => syncShardName(index));
}


/** KV key for a logical deployment's global-auto shard map. */
export function syncShardMapKey(instance = "global"): string {
  return `sync-shard-map:${instance}`;
}

export interface SyncShardMapEntry {
  shard: number;
  name: string;
  region?: SyncRegionHint;
}

export interface SyncShardMap {
  version: 1;
  topology: "global-auto";
  updatedAt: number;
  shards: SyncShardMapEntry[];
}

export interface SyncShardReport {
  shard: number;
  name?: string;
  region?: SyncRegionHint;
  connections: number;
  version?: number;
  updatedAt?: number;
}

/** 解析 KV / JSON 中的 shard map；损坏时返回 null。 */
export function parseSyncShardMap(value: unknown): SyncShardMap | null {
  if (value === null || value === undefined) return null;
  try {
    const parsed =
      typeof value === "string" ? JSON.parse(value) : (value as unknown);
    if (!parsed || typeof parsed !== "object") return null;
    const candidate = parsed as Partial<SyncShardMap>;
    if (candidate.version !== 1 || !Array.isArray(candidate.shards)) return null;
    const shards = candidate.shards
      .filter(
        (entry): entry is SyncShardMapEntry =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as SyncShardMapEntry).shard === "number" &&
          typeof (entry as SyncShardMapEntry).name === "string",
      )
      .map((entry) => ({
        shard: entry.shard,
        name: entry.name,
        ...(entry.region ? { region: entry.region } : {}),
      }));
    if (shards.length === 0) return null;
    return {
      version: 1,
      topology: "global-auto",
      updatedAt: Number(candidate.updatedAt ?? Date.now()),
      shards,
    };
  } catch {
    return null;
  }
}

/**
 * 根据 SyncDO 上报的连接数生成 global-auto shard map。
 *
 * 基础 shard 数 = regions × shardsPerRegion；总连接数超过
 * targetConnectionsPerShard 时按比例增加 shard，最多 MAX_SYNC_SHARDS。
 */
export function buildSyncShardMap(options: {
  regions?: readonly SyncRegionHint[];
  shardsPerRegion?: number;
  targetConnectionsPerShard?: number;
  reports?: readonly SyncShardReport[];
  now?: number;
}): SyncShardMap {
  const regions =
    options.regions && options.regions.length > 0
      ? [...options.regions]
      : [undefined];
  const perRegion = Math.max(1, Math.floor(options.shardsPerRegion ?? 1));
  const target = Math.max(1, Math.floor(options.targetConnectionsPerShard ?? 500));
  const totalConnections = (options.reports ?? []).reduce(
    (sum, report) => sum + Math.max(0, Number(report.connections) || 0),
    0,
  );
  const desired = Math.max(
    regions.length * perRegion,
    Math.ceil(totalConnections / target),
  );
  const count = Math.max(1, Math.min(desired, MAX_SYNC_SHARDS));
  const now = options.now ?? Date.now();
  return {
    version: 1,
    topology: "global-auto",
    updatedAt: now,
    shards: Array.from({ length: count }, (_, index) => ({
      shard: index,
      name: syncShardName(index),
      ...(regions[index % regions.length]
        ? { region: regions[index % regions.length] }
        : {}),
    })),
  };
}

/** 在 global-auto map 中选择 shard；显式 shard / 区域亲和与静态路由一致。 */
export function selectSyncShardFromMap(
  request: Request,
  map: SyncShardMap,
  routing: SyncRoutingConfig = {},
): SyncShardMapEntry {
  const url = new URL(request.url);
  const explicit =
    url.searchParams.get("shard") ?? request.headers.get("x-vultro-sync-shard");
  if (explicit !== null && explicit.trim() !== "") {
    const parsed = Number(explicit);
    if (Number.isFinite(parsed)) {
      const index = Math.max(0, Math.min(Math.floor(parsed), map.shards.length - 1));
      return map.shards[index]!;
    }
  }
  const requestedRegion = resolveRequestRegion(request, routing);
  const regional = requestedRegion
    ? map.shards.filter((entry) => entry.region === requestedRegion)
    : [];
  const candidates = regional.length > 0 ? regional : map.shards;
  const key =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for") ??
    request.headers.get("user-agent") ??
    "anonymous";
  return candidates[hashString(key) % candidates.length]!;
}


/** KV binding 的最小结构；Cloudflare KV / 测试 fake 都适用。 */
export interface SyncShardMapKvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

/**
 * 从 KV 或 SyncCoordinator 读取 global-auto shard map。
 *
 * 优先 KV（低延迟、每个请求一次 get），没有 KV 时回退到 coordinator
 * 的 `/map` 接口。两者都未配置时返回 null，调用方使用静态 shard 配置。
 */
export async function resolveSyncShardMapFromEnv(
  env: Record<string, unknown>,
  instance = "global",
): Promise<SyncShardMap | null> {
  const key = syncShardMapKey(instance);
  const kv = env.VULTRO_SYNC_SHARD_MAP as SyncShardMapKvLike | undefined;
  if (kv && typeof kv.get === "function") {
    try {
      const map = parseSyncShardMap(await kv.get(key));
      if (map) return map;
    } catch {
      // KV 短暂不可用时继续尝试 coordinator。
    }
  }
  const namespace = env.VULTRO_SYNC_COORDINATOR as
    | {
        idFromName(name: string): unknown;
        get(id: unknown): { fetch(request: Request): Promise<Response> };
      }
    | undefined;
  if (namespace && typeof namespace.get === "function") {
    try {
      const stub = namespace.get(namespace.idFromName(instance));
      const response = await stub.fetch(
        new Request(`https://sync-coordinator.internal/map?instance=${encodeURIComponent(instance)}`),
      );
      if (response.ok) return parseSyncShardMap(await response.text());
    } catch {
      // Coordinator 不可用时回退静态拓扑。
    }
  }
  return null;
}


/** 从 env 解析 countryMap / regionMap / defaultRegion。 */
export function resolveSyncRouting(
  env: Record<string, unknown>,
  fallback: SyncRoutingConfig = {},
): SyncRoutingConfig {
  const parseMap = (value: unknown): Record<string, string> | undefined => {
    if (typeof value !== "string" || value.trim() === "") return undefined;
    try {
      const parsed = JSON.parse(value) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return undefined;
      }
      return Object.fromEntries(
        Object.entries(parsed)
          .filter(([, region]) => typeof region === "string")
          .map(([key, region]) => [key.toUpperCase(), region as string]),
      );
    } catch {
      return undefined;
    }
  };
  return {
    countryMap: parseMap(env.VULTRO_SYNC_COUNTRY_MAP) ?? fallback.countryMap,
    regionMap: parseMap(env.VULTRO_SYNC_REGION_MAP) ?? fallback.regionMap,
    defaultRegion:
      (typeof env.VULTRO_SYNC_DEFAULT_REGION === "string"
        ? env.VULTRO_SYNC_DEFAULT_REGION
        : undefined) ?? fallback.defaultRegion,
    useColoAsRegion:
      env.VULTRO_SYNC_USE_COLO === "true" || fallback.useColoAsRegion,
  };
}
