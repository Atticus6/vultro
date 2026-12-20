/** `.vultro/agent/status.json`：供 `vultro mcp` 自动发现运行中的 Nitro dev 后端。 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** 状态文件格式版本；与 CLI 的约定保持一致。 */
export const AGENT_STATUS_VERSION = 1;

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

/** 状态文件路径：项目根目录下 `.vultro/agent/status.json`。 */
export function agentStatusPath(rootDir: string): string {
  return join(rootDir, ".vultro", "agent", "status.json");
}

/** 读取现有状态文件；不存在、损坏或版本不一致时返回 undefined。 */
export function readAgentStatus(rootDir: string): AgentStatus | undefined {
  try {
    const raw = JSON.parse(readFileSync(agentStatusPath(rootDir), "utf8")) as {
      statusVersion?: unknown;
    };
    if (raw.statusVersion !== AGENT_STATUS_VERSION) return undefined;
    return raw as AgentStatus;
  } catch {
    return undefined;
  }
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
  try {
    const target = agentStatusPath(rootDir);
    mkdirSync(dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    // 原子替换，MCP 读取时不会看到半截 JSON。
    renameSync(temporary, target);
  } catch {
    // 状态文件是辅助文件，失败不阻断 dev server。
  }
}
