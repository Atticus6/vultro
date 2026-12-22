/** `.vultro/agent/status.json`：供 `vultro mcp` 自动发现运行中的 Nitro dev 后端。 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** 状态文件格式版本；与 CLI 的约定保持一致。 */
export const AGENT_STATUS_VERSION = 1;

/** 锁等待时间（毫秒）；状态写入很快，超时视为辅助状态写入失败。 */
const LOCK_BUSY_TIMEOUT_MS = 1500;

/** 写入状态文件的结构（字段与旧 vite-plugin / CLI 约定一致）。 */
export interface AgentStatus {
  statusVersion: typeof AGENT_STATUS_VERSION;
  /** dev server 进程 pid；MCP 用它判断进程是否还活着。 */
  pid: number;
  startedAt: string;
  /** 运行时标识，例如 bun / cloudflare-module / nitro。 */
  runtime: string;
  /** 后端地址（含挂载前缀），例如 http://localhost:3000/convex。 */
  backendUrl: string;
  /** dev server 是否已经就绪。 */
  ready: boolean;
  updatedAt: string;
  /** dev server 是否已经关闭。 */
  stopped: boolean;
}

/** node:sqlite 的最小同步接口，避免依赖实验 API 的类型声明。 */
interface SyncDatabase {
  exec(sql: string): void;
  close(): void;
}

type SyncDatabaseConstructor = new (path: string) => SyncDatabase;

const require = createRequire(import.meta.url);
let databaseConstructor: SyncDatabaseConstructor | undefined;

/** 懒加载同步 SQLite：Bun 用 bun:sqlite，Node >= 22.18 用 node:sqlite。 */
function createLockDatabase(path: string): SyncDatabase {
  if (!databaseConstructor) {
    const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
    const sqlite = require(isBun ? "bun:sqlite" : "node:sqlite") as {
      DatabaseSync?: SyncDatabaseConstructor;
      Database?: SyncDatabaseConstructor;
    };
    const constructor = sqlite.DatabaseSync ?? sqlite.Database;
    if (!constructor) {
      throw new Error("当前运行时缺少可用的同步 SQLite 实现");
    }
    databaseConstructor = constructor;
  }
  return new databaseConstructor(path);
}

/** 状态文件路径：项目根目录下 `.vultro/agent/status.json`。 */
export function agentStatusPath(rootDir: string): string {
  return join(rootDir, ".vultro", "agent", "status.json");
}

/** 校验状态文件字段类型；版本匹配但字段损坏时不能进入局部更新流程。 */
function isAgentStatus(value: unknown): value is AgentStatus {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  return (
    raw.statusVersion === AGENT_STATUS_VERSION &&
    typeof raw.pid === "number" &&
    Number.isInteger(raw.pid) &&
    raw.pid > 0 &&
    typeof raw.startedAt === "string" &&
    typeof raw.runtime === "string" &&
    typeof raw.backendUrl === "string" &&
    typeof raw.ready === "boolean" &&
    typeof raw.updatedAt === "string" &&
    typeof raw.stopped === "boolean"
  );
}

/** 读取现有状态文件；不存在、损坏或字段类型无效时返回 undefined。 */
export function readAgentStatus(rootDir: string): AgentStatus | undefined {
  try {
    const raw: unknown = JSON.parse(
      readFileSync(agentStatusPath(rootDir), "utf8"),
    );
    return isAgentStatus(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 在 SQLite 写事务锁内执行状态读改写。
 *
 * SQLite 的 BEGIN IMMEDIATE 提供跨进程排他锁并在进程崩溃时自动回滚，不依赖
 * 文件年龄或创建顺序，也不会留下需要人工回收的锁文件。
 */
function withStatusLock<T>(rootDir: string, callback: () => T): T {
  const target = agentStatusPath(rootDir);
  mkdirSync(dirname(target), { recursive: true });
  const database = createLockDatabase(`${target}.lock.sqlite`);
  let inTransaction = false;
  try {
    database.exec(`PRAGMA busy_timeout = ${LOCK_BUSY_TIMEOUT_MS}`);
    database.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    const result = callback();
    database.exec("COMMIT");
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // 连接出错时回滚可能失败，关闭连接后 SQLite 会自动释放锁。
      }
    }
    throw error;
  } finally {
    try {
      database.close();
    } catch {
      // 关闭失败不影响已提交的状态文件。
    }
  }
}

/** 在已持有状态锁时完成读改写与原子替换。 */
function writeAgentStatusUnlocked(
  rootDir: string,
  patch: Partial<AgentStatus>,
): void {
  const now = new Date().toISOString();
  const previous = readAgentStatus(rootDir);
  const next: AgentStatus = {
    statusVersion: AGENT_STATUS_VERSION,
    pid: patch.pid ?? previous?.pid ?? process.pid,
    startedAt: patch.startedAt ?? previous?.startedAt ?? now,
    runtime: patch.runtime ?? previous?.runtime ?? "nitro",
    backendUrl: patch.backendUrl ?? previous?.backendUrl ?? "",
    ready: patch.ready ?? previous?.ready ?? false,
    updatedAt: now,
    stopped: patch.stopped ?? previous?.stopped ?? false,
  };
  const target = agentStatusPath(rootDir);
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  // 原子替换，MCP 读取时不会看到半截 JSON。
  renameSync(temporary, target);
}

/**
 * 局部更新状态文件并原子写入。
 *
 * 未传入的字段沿用旧值；写入失败视为尽力而为，不影响 dev server 启动。
 */
export function writeAgentStatus(
  rootDir: string,
  patch: Partial<AgentStatus>,
): void {
  try {
    withStatusLock(rootDir, () => writeAgentStatusUnlocked(rootDir, patch));
  } catch {
    // 状态文件是辅助文件，失败不阻断 dev server。
  }
}

/**
 * 仅当现有状态仍属于指定进程时更新状态。
 *
 * 所有权检查与状态替换在同一把跨进程锁内完成，避免旧进程在检查后覆盖新进程的
 * 状态；写入失败同样视为尽力而为。
 */
export function writeAgentStatusIfOwner(
  rootDir: string,
  ownerPid: number,
  patch: Partial<AgentStatus>,
  expectedStartedAt?: string,
): boolean {
  try {
    return withStatusLock(rootDir, () => {
      const previous = readAgentStatus(rootDir);
      if (previous?.pid !== ownerPid) return false;
      // 同进程内重启 Vite 会复用 PID，再用 startedAt 区分新旧实例。
      if (
        expectedStartedAt !== undefined &&
        previous.startedAt !== expectedStartedAt
      ) {
        return false;
      }
      writeAgentStatusUnlocked(rootDir, { ...patch, pid: ownerPid });
      return true;
    });
  } catch {
    return false;
  }
}
