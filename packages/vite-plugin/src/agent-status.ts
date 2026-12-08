import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * ============================================================================
 * Agent status file (`.vultro/agent/status.json`)
 * ============================================================================
 *
 * On dev startup a machine-readable status snapshot is written into the data
 * directory, so external scripts / agents (CI probes, desktop apps, ops scripts)
 * can observe whether the dev server is alive and ready:
 *
 * ```json
 * {
 *   "statusVersion": 1,
 *   "pid": 495279,
 *   "startedAt": "2026-12-03T05:48:39.402Z",
 *   "runtime": "bun",
 *   "storage": "local",
 *   "docStore": "sqlite",
 *   "backendUrl": "http://127.0.0.1:3210",
 *   "ready": false,
 *   "updatedAt": "2026-12-03T05:52:57.208Z",
 *   "stopped": true
 * }
 * ```
 *
 * Lifecycle:
 * - `start`: created / reset when the dev server starts (`ready` / `stopped` go
 *   back to false);
 * - `ready`: set to `ready: true` the first time `<backendUrl><prefix>/health`
 *   returns 200;
 * - `stop`: set to `stopped: true` when the dev server closes.
 *
 * An abnormal exit (kill -9) never writes `stopped`, leaving `stopped: false`
 * and the old `pid` in the file — consumers should check whether that `pid` is
 * still alive to decide whether the process really exists.
 */

/** Structure version; bumped whenever field semantics change. */
export const AGENT_STATUS_VERSION = 1;

/** Full structure of `agent/status.json`. */
export interface AgentStatus {
  /** Structure version; consumers use it for compatibility decisions. */
  statusVersion: typeof AGENT_STATUS_VERSION;
  /** The dev server process that wrote the file (the Vite main process). */
  pid: number;
  /** When the dev server started this time (ISO 8601). */
  startedAt: string;
  /** Runtime: `bun` / `node` / `cloudflare` / `cloud`. */
  runtime: string;
  /** File storage backend name (e.g. `r2` / `local` / `s3`). */
  storage?: string;
  /** Document store backend name (e.g. `sqlite` / `d1` / `postgres` / `mysql`). */
  docStore?: string;
  /**
   * Reachable address of the backend API, **including the route prefix** (e.g.
   * `http://localhost:8788/v1`). The API lives at `<backendUrl>/api/*` and
   * health at `<backendUrl>/health`.
   */
  backendUrl: string;
  /** Whether the backend health check has passed. */
  ready: boolean;
  /** Time of the most recent write (ISO 8601). */
  updatedAt: string;
  /** Whether the dev server shut down cleanly; it stays false after an abnormal exit. */
  stopped: boolean;
}

/** Absolute path of `agent/status.json`: `<dataDir>/agent/status.json`. */
export function agentStatusPath(dataDir: string): string {
  return join(dataDir, "agent", "status.json");
}

/** Reads the current status; returns undefined when missing or corrupt (never throws, the file is best-effort). */
export function readAgentStatus(dataDir: string): Partial<AgentStatus> | undefined {
  try {
    const raw = JSON.parse(readFileSync(agentStatusPath(dataDir), "utf8")) as {
      statusVersion?: unknown;
      startedAt?: unknown;
      ready?: unknown;
      stopped?: unknown;
    };
    if (raw.statusVersion !== AGENT_STATUS_VERSION) return undefined;
    return raw as Partial<AgentStatus>;
  } catch {
    return undefined;
  }
}

/** Merges and writes; the `now` argument only exists so tests can inject time. */
function mergeWrite(
  dataDir: string,
  patch: Partial<AgentStatus>,
  now = new Date().toISOString(),
): AgentStatus | undefined {
  const existing = readAgentStatus(dataDir);
  const storage = patch.storage ?? existing?.storage;
  const docStore = patch.docStore ?? existing?.docStore;
  const next: AgentStatus = {
    statusVersion: AGENT_STATUS_VERSION,
    pid: patch.pid ?? existing?.pid ?? process.pid,
    startedAt: existing?.startedAt ?? now,
    runtime: patch.runtime ?? existing?.runtime ?? "node",
    ...(storage ? { storage } : {}),
    ...(docStore ? { docStore } : {}),
    backendUrl: patch.backendUrl ?? existing?.backendUrl ?? "",
    ready: patch.ready ?? existing?.ready ?? false,
    updatedAt: now,
    stopped: patch.stopped ?? existing?.stopped ?? false,
  };
  const path = agentStatusPath(dataDir);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    return next;
  } catch {
    // Skip silently when the data directory is not writable (a read-only
    // environment, for example); the status file is best-effort.
    return undefined;
  }
}

/**
 * Dev server start: creates / resets the status file.
 *
 * Reusing an existing `startedAt` would muddy its meaning ("when did this start
 * happen"), so the old value is explicitly replaced with the current time and the
 * previous `stopped` is cleared.
 */
export function startAgentStatus(
  dataDir: string,
  init: {
    pid: number;
    runtime: string;
    backendUrl: string;
    storage?: string;
    docStore?: string;
  },
): AgentStatus | undefined {
  return mergeWrite(dataDir, {
    pid: init.pid,
    runtime: init.runtime,
    ...(init.storage ? { storage: init.storage } : {}),
    ...(init.docStore ? { docStore: init.docStore } : {}),
    backendUrl: init.backendUrl,
    ready: false,
    stopped: false,
  });
}

/** Backend health passed: `ready: true`. Ignored when the file does not exist (no start happened). */
export function readyAgentStatus(dataDir: string): AgentStatus | undefined {
  if (!readAgentStatus(dataDir)) return undefined;
  return mergeWrite(dataDir, { ready: true, stopped: false });
}

/** Dev server closed: `stopped: true`. Ignored when the file does not exist (no start happened). */
export function stopAgentStatus(dataDir: string): AgentStatus | undefined {
  if (!readAgentStatus(dataDir)) return undefined;
  return mergeWrite(dataDir, { stopped: true });
}

/** Options for polling backend health. */
export interface WaitReadyOptions {
  /** Total timeout; 60s by default (the first codegen plus a cold start can be slow). */
  timeoutMs?: number;
  /** Poll interval; 1s by default. */
  intervalMs?: number;
  /** Give up polling as soon as it returns true (the dev server closed, for example). */
  isCancelled?: () => boolean;
}

/**
 * Polls `<backendUrl>/health` until it answers 200.
 *
 * `backendUrl` must already include the route prefix (e.g.
 * `http://localhost:8788/v1`); health sits below the prefix, i.e. `/v1/health`.
 *
 * A timeout or network error is not a failure — it only returns false, the status
 * file keeps `ready: false`, and consumers decide together with the pid's
 * liveness. Every timer is `unref`ed so it never keeps the process alive.
 */
export async function waitUntilBackendReady(
  backendUrl: string,
  options: WaitReadyOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const intervalMs = options.intervalMs ?? 1_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (options.isCancelled?.()) return false;
    try {
      const response = await fetch(`${backendUrl}/health`, {
        method: "GET",
        signal: AbortSignal.timeout(intervalMs),
      });
      if (response.ok) return true;
    } catch {
      // The backend is not up yet (connection refused / timeout); keep polling.
    }
    await new Promise<void>((resolveSleep) => {
      const timer = setTimeout(resolveSleep, intervalMs);
      // Do not keep the dev server process alive.
      (timer as unknown as { unref?: () => void }).unref?.();
    });
  }
  return false;
}
