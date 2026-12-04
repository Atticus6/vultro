import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * ============================================================================
 * Agent 状态文件（`.vultro/agent/status.json`）
 * ============================================================================
 *
 * dev 环境启动时在数据目录下写入一份机器可读的状态快照，供外部脚本 /
 * agent（CI 探针、桌面端、运维脚本）感知 dev server 的存活与就绪状态：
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
 * 生命周期：
 * - `start`：dev server 启动时创建 / 重置（`ready` / `stopped` 归 false）；
 * - `ready`：`<backendUrl><prefix>/health` 第一次返回 200 时置 `ready: true`；
 * - `stop`：dev server 关闭时置 `stopped: true`。
 *
 * 异常退出（kill -9）不会写 `stopped`，此时文件里留下 `stopped: false` 和
 * 旧的 `pid` —— 消费方应该用 `pid` 的存活检测判断进程是否真的还在。
 */

/** 结构版本号；字段语义变化时递增。 */
export const AGENT_STATUS_VERSION = 1;

/** `agent/status.json` 的完整结构。 */
export interface AgentStatus {
  /** 结构版本；消费方据此做兼容判断。 */
  statusVersion: typeof AGENT_STATUS_VERSION;
  /** 写入该文件的 dev server 进程（Vite 主进程）。 */
  pid: number;
  /** dev server 本次启动时间（ISO 8601）。 */
  startedAt: string;
  /** 运行时：`bun` / `node` / `cloudflare` / `cloud`。 */
  runtime: string;
  /** 文件存储后端名（例如 `r2` / `local` / `s3`）。 */
  storage?: string;
  /** 文档存储后端名（例如 `sqlite` / `d1` / `postgres` / `mysql`）。 */
  docStore?: string;
  /**
   * 后端 API 的可达地址，**含路由前缀**（例如 `http://localhost:8788/v1`）。
   * API 挂在 `<backendUrl>/api/*`，health 在 `<backendUrl>/health`。
   */
  backendUrl: string;
  /** 后端 health 检查是否已经通过。 */
  ready: boolean;
  /** 最近一次写入时间（ISO 8601）。 */
  updatedAt: string;
  /** dev server 是否已正常关闭；异常退出时保持 false。 */
  stopped: boolean;
}

/** `agent/status.json` 的绝对路径：`<dataDir>/agent/status.json`。 */
export function agentStatusPath(dataDir: string): string {
  return join(dataDir, "agent", "status.json");
}

/** 读取现有状态；缺失或损坏时返回 undefined（不抛错，状态文件是尽力而为）。 */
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

/** 合并写入；`now` 参数仅供测试注入时间。 */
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
    // 数据目录不可写（例如只读环境）时静默跳过；状态文件是尽力而为的。
    return undefined;
  }
}

/**
 * dev server 启动：创建 / 重置状态文件。
 *
 * 复用已有的 `startedAt` 会导致时间语义混乱（「这次启动是什么时候开始的」），
 * 所以这里显式用当前时间覆盖旧的 `startedAt`，并清掉上一次的 `stopped`。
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

/** 后端 health 通过：`ready: true`。文件不存在（未 start）时忽略。 */
export function readyAgentStatus(dataDir: string): AgentStatus | undefined {
  if (!readAgentStatus(dataDir)) return undefined;
  return mergeWrite(dataDir, { ready: true, stopped: false });
}

/** dev server 关闭：`stopped: true`。文件不存在（未 start）时忽略。 */
export function stopAgentStatus(dataDir: string): AgentStatus | undefined {
  if (!readAgentStatus(dataDir)) return undefined;
  return mergeWrite(dataDir, { stopped: true });
}

/** 轮询后端 health 的选项。 */
export interface WaitReadyOptions {
  /** 总超时；默认 60s（首次 codegen + 冷启动可能比较慢）。 */
  timeoutMs?: number;
  /** 轮询间隔；默认 1s。 */
  intervalMs?: number;
  /** 返回 true 时立即放弃轮询（例如 dev server 已关闭）。 */
  isCancelled?: () => boolean;
}

/**
 * 轮询 `<backendUrl>/health` 直到返回 200。
 *
 * `backendUrl` 需要已包含路由前缀（例如 `http://localhost:8788/v1`），
 * health 挂在前缀之下，即 `/v1/health`。
 *
 * 超时或网络错误不算失败——只返回 false，状态文件保持 `ready: false`，
 * 由消费方结合 pid 存活性自行判断。定时器全部 `unref`，不会阻止进程退出。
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
      // 后端还没起来（连接拒绝 / 超时）；继续轮询。
    }
    await new Promise<void>((resolveSleep) => {
      const timer = setTimeout(resolveSleep, intervalMs);
      // 不阻止 dev server 进程退出。
      (timer as unknown as { unref?: () => void }).unref?.();
    });
  }
  return false;
}
