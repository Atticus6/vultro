/** .vultro/agent/status.json：供 vultro mcp 自动发现运行中的 standalone dev 后端。 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** 状态文件格式版本。 */
export const AGENT_STATUS_VERSION = 1;

/** 写入状态文件的结构。 */
export interface AgentStatus {
  statusVersion: typeof AGENT_STATUS_VERSION;
  /** dev server 进程 pid；MCP 用来判断进程是否仍存活。 */
  pid: number;
  startedAt: string;
  /** 运行时标识（standalone CLI dev 为 bun）。 */
  runtime: string;
  /** 后端地址（包含挂载前缀）。 */
  backendUrl: string;
  /** dev server 是否已就绪。 */
  ready: boolean;
  updatedAt: string;
  /** dev server 是否已经停止。 */
  stopped: boolean;
}

/** 状态文件路径。 */
export function agentStatusPath(rootDir: string): string {
  return join(rootDir, ".vultro", "agent", "status.json");
}

/** 读取当前状态文件；不存在、损坏或版本不一致时返回 undefined。 */
export function readAgentStatus(rootDir: string): AgentStatus | undefined {
  const path = agentStatusPath(rootDir);
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      statusVersion?: unknown;
    };
    if (raw.statusVersion !== AGENT_STATUS_VERSION) return undefined;
    return raw as AgentStatus;
  } catch {
    return undefined;
  }
}

/** 局部更新状态文件，并采用临时文件 rename 的原子写。 */
export function writeAgentStatus(rootDir: string, patch: Partial<AgentStatus>): void {
  const now = new Date().toISOString();
  const previous = readAgentStatus(rootDir);
  const next: AgentStatus = {
    statusVersion: AGENT_STATUS_VERSION,
    pid: patch.pid ?? previous?.pid ?? process.pid,
    startedAt: patch.startedAt ?? previous?.startedAt ?? now,
    runtime: patch.runtime ?? previous?.runtime ?? "bun",
    backendUrl: patch.backendUrl ?? previous?.backendUrl ?? "",
    ready: patch.ready ?? previous?.ready ?? false,
    updatedAt: now,
    stopped: patch.stopped ?? previous?.stopped ?? false,
  };
  try {
    const target = agentStatusPath(rootDir);
    mkdirSync(dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(temporary, target);
  } catch {
    // 状态文件是辅助文件，失败不阻断 dev server 启动。
  }
}
