/**
 * ============================================================================
 * SyncDO sharding / multi-region topology helpers
 * ============================================================================
 *
 * A single SyncDO instance places all WebSocket connections on one Durable Object. Vultro
 * supports splitting the sync layer across multiple shards:
 *
 * - The Worker uses consistent hashing based on an explicit `?shard=` or client IP /
 *   User-Agent;
 * - After a commit, `VultroDO` fans the version number out to all shards, ensuring every
 *   shard (and every region's shards in a multi-region deployment) advances to the same
 *   commit version;
 * - shard 0 keeps the historical name `global`, so existing single-instance deployments
 *   need no migration.
 *
 * Only pure functions live here so both Worker / VultroDO can reuse them, avoiding
 * algorithm drift.
 */

/** Default shard count; keeps single-instance behavior when unset. */
export const DEFAULT_SYNC_SHARDS = 1;

/** Maximum number of shards, preventing misconfiguration from creating too many DOs. */
export const MAX_SYNC_SHARDS = 64;

/** Allowed values for Cloudflare Durable Object locationHint. */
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

/** countryMap / regionMap routing configuration. */
export interface SyncRoutingConfig {
  /** ISO country code (e.g. DE) → region hint. */
  countryMap?: Record<string, SyncRegionHint | string>;
  /** Continent / colo / custom key → region hint. */
  regionMap?: Record<string, SyncRegionHint | string>;
  /** Region used when nothing matches. */
  defaultRegion?: SyncRegionHint | string;
  /** Whether to treat request.cf.colo as a region key. */
  useColoAsRegion?: boolean;
}

/** Default region affinity order; only used with explicit config or cf.continent. */
export const DEFAULT_SYNC_REGIONS: SyncRegionHint[] = ["enam", "weur", "apac", "eeur"];

/** Parse `VULTRO_SYNC_REGIONS=enam,weur,...`; invalid values are ignored. */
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

/** Region hint for a shard; returns undefined when unconfigured. */
export function syncShardRegion(
  regions: readonly SyncRegionHint[],
  shard: number,
): SyncRegionHint | undefined {
  return regions[shard];
}

/** Default continent → region mapping. */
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
 * Resolve the request's region.
 *
 * Priority:
 * 1. Explicit `?region=` / `x-vultro-sync-region`;
 * 2. `countryMap[request.cf.country]`;
 * 3. `regionMap[request.cf.colo]` (useColoAsRegion) or `regionMap[continent]`;
 * 4. Default continent mapping;
 * 5. `defaultRegion`.
 */
export function resolveRequestRegion(
  request: Request,
  routing: SyncRoutingConfig = {},
): SyncRegionHint | undefined {
  const url = new URL(request.url);
  const explicit =
    url.searchParams.get("region") ?? request.headers.get("x-vultro-sync-region");
  if (explicit) {
    const region = asRegion(explicit);
    if (region) return region;
  }
  const cf = (
    request as unknown as {
      cf?: { country?: string; continent?: string; colo?: string };
    }
  ).cf;
  const country = cf?.country?.toUpperCase();
  if (country && routing.countryMap?.[country]) {
    const region = asRegion(routing.countryMap[country]);
    if (region) return region;
  }
  if (routing.useColoAsRegion && cf?.colo) {
    const region = asRegion(
      routing.regionMap?.[cf.colo.toUpperCase()] ?? routing.regionMap?.[cf.colo],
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

/** Find the first shard hosting the given region. */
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
 * Parse the shard count.
 *
 * Accepts a number or string (env var / text binding); invalid values fall back to the
 * default, and out-of-range values are clamped to 1..MAX_SYNC_SHARDS.
 */
export function resolveSyncShardCount(
  value: unknown,
  fallback = DEFAULT_SYNC_SHARDS,
): number {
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
 * Durable Object instance name for a shard.
 *
 * Shard 0 keeps `global` for smooth upgrades of existing deployments; others are
 * `sync-1`, `sync-2`...
 */
export function syncShardName(index: number): string {
  const normalized = Math.max(0, Math.floor(index));
  return normalized === 0 ? "global" : `sync-${normalized}`;
}

/** Stable FNV-1a string hash used to map clients to shards. */
function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Select the WebSocket shard.
 *
 * Priority:
 * 1. Explicit `?shard=N` (local debugging / load testing / targeted connections);
 * 2. The `x-vultro-sync-shard` request header (reverse proxy or custom routing);
 * 3. Consistent hashing of `CF-Connecting-IP` / `X-Forwarded-For` / `User-Agent`.
 *
 * A given client stays on the same shard for a fixed shard count, so a page refresh
 * never switches shards and loses subscription state.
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
  const explicit =
    url.searchParams.get("shard") ?? request.headers.get("x-vultro-sync-shard");
  if (explicit !== null && explicit.trim() !== "") {
    const parsed = Number(explicit);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.min(Math.floor(parsed), count - 1));
    }
  }
  // Region affinity: explicit region / countryMap / regionMap / continent default.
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

/** List of instance names for all shards. */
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

/** Parse a shard map from KV / JSON; returns null if corrupted. */
export function parseSyncShardMap(value: unknown): SyncShardMap | null {
  if (value === null || value === undefined) return null;
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : (value as unknown);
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
 * Build a global-auto shard map from connection counts reported by SyncDO.
 *
 * Base shard count = regions × shardsPerRegion; when total connections exceed
 * targetConnectionsPerShard, add shards proportionally, up to MAX_SYNC_SHARDS.
 */
export function buildSyncShardMap(options: {
  regions?: readonly SyncRegionHint[];
  shardsPerRegion?: number;
  targetConnectionsPerShard?: number;
  reports?: readonly SyncShardReport[];
  now?: number;
}): SyncShardMap {
  const regions =
    options.regions && options.regions.length > 0 ? [...options.regions] : [undefined];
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

/** Picks a shard in a global-auto map; explicit shard / region affinity wins. */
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

/** Minimal KV binding shape; works with Cloudflare KV and test fakes. */
export interface SyncShardMapKvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

/**
 * Read the global-auto shard map from KV or SyncCoordinator.
 *
 * Prefer KV (low latency, one get per request); without KV, fall back to the
 * coordinator's `/map` endpoint. If neither is configured, return null and let the caller
 * use static shard config.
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
      // If KV is temporarily unavailable, keep trying the coordinator.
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
        new Request(
          `https://sync-coordinator.internal/map?instance=${encodeURIComponent(instance)}`,
        ),
      );
      if (response.ok) return parseSyncShardMap(await response.text());
    } catch {
      // Fall back to static topology when the coordinator is unavailable.
    }
  }
  return null;
}

/** Parse countryMap / regionMap / defaultRegion from env. */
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
    useColoAsRegion: env.VULTRO_SYNC_USE_COLO === "true" || fallback.useColoAsRegion,
  };
}
