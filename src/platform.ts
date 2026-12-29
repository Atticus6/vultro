/**
 * 平台能力接口。
 *
 * `@vultro/core` 只依赖这里的类型，不直接 import `cloudflare:workers`、不读
 * `env`、不依赖 Analytics Engine / D1 / R2。具体实现由 `@vultro/backend`
 * 在 Worker 启动时注入（托管模式通过 WfP 注入的 `platform.js` +
 * Service Binding）。
 */

import type { ExecutionMetric } from "./engine.ts";

/** 调用来源；用于日志详情的 Caller 字段。 */
export type ExecutionCaller =
  "client" | "cron" | "scheduler" | "http" | "system" | "nested";

/** 身份类型；只存类型，不存邮箱 / token 等原始身份。 */
export type IdentityType = "anonymous" | "user" | "system";

/**
 * 一次请求 / 执行的上下文。
 *
 * - `requestId`：同一个 HTTP / cron / scheduler 请求内共享；
 * - `executionId`：本次函数执行唯一；
 * - `parentExecutionId`：action 里嵌套调用时指向父执行；
 * - `rootExecutionId`：整棵调用树的根；
 * - `depth`：根为 0，嵌套调用递增。
 */
export interface ExecutionMeta {
  requestId: string;
  executionId: string;
  parentExecutionId?: string;
  rootExecutionId: string;
  caller: ExecutionCaller;
  identityType: IdentityType;
  depth: number;
}

/**
 * 一次执行的资源计数。
 *
 * 字段先按 Convex 日志详情的 Resources Used 对齐；暂不支持的指标保持 0，
 * 由 Dashboard 决定显示 0 还是 “—”，不要伪造精确值。
 */
export interface ExecutionResources {
  /** 执行内存（MB）；DO 固定 128，先由平台 adapter 填充。 */
  memoryMb: number;
  /** CPU / handler 时间（ms）。 */
  cpuTimeMs: number;
  /** DO SQLite 行读取 / 写入。 */
  dbRowsRead: number;
  dbRowsWritten: number;
  /** DO SQLite 不直接暴露 per-execution 字节；先保留 0 或估算。 */
  dbBytesRead: number;
  dbBytesWritten: number;
  /** R2 文件读写字节。 */
  fileBytesRead: number;
  fileBytesWritten: number;
  /** 未实现的能力先保持 0。 */
  textSearchBytesQueried: number;
  textSearchBytesWritten: number;
  vectorSearchBytesQueried: number;
  vectorSearchBytesWritten: number;
  /** 返回值 JSON 字节数。 */
  returnBytes: number;
}

/** cron 执行记录；与 dashboard 的 listCronJobRuns 对齐。 */
export interface CronRunRecord {
  id: string;
  name: string;
  path: string;
  startedAt: number;
  finishedAt: number;
  scheduledAt: number;
  status: "success" | "error";
  error: string | null;
}

/** 一次遥测点；由 backend adapter 映射到 Analytics Engine。 */
export type TelemetryPoint =
  | {
      type: "call";
      deploymentId: string;
      teamId: string;
      projectId: string;
      teamSlug: string;
      projectSlug: string;
      requestId: string;
      executionId: string;
      parentExecutionId?: string;
      rootExecutionId: string;
      identityType: IdentityType;
      caller: ExecutionCaller;
      path: string;
      kind: ExecutionMetric["kind"];
      status: ExecutionMetric["status"];
      component: string;
      environment: "isolate" | "node";
      error: string;
      durationMs: number;
      startedAt: number;
      finishedAt: number;
      logLineCount: number;
      droppedLogLines: number;
      statusCode: number;
      flags: string;
      resources: ExecutionResources;
    }
  | {
      type: "cron";
      deploymentId: string;
      teamId: string;
      projectId: string;
      teamSlug: string;
      projectSlug: string;
      run: CronRunRecord;
      flags: string;
    };

/** 一批遥测点；transport 由实现决定。 */
export interface TelemetryBatch {
  schemaVersion: 1;
  points: TelemetryPoint[];
}

/** 平台 ingest 的鉴权参数。 */
export interface PlatformAuth {
  /** WfP 注入的 telemetry token；HMAC 绑定 deployment / team / project。 */
  token: string;
}

/** 平台 ingest 的批量结果。 */
export interface PlatformAck {
  accepted: number;
  dropped: number;
}

/** WfP Service Binding 的 RPC 契约。 */
export interface VultroPlatformService {
  recordTelemetry(
    batch: TelemetryBatch,
    auth: PlatformAuth,
  ): Promise<PlatformAck>;
}

/** 平台能力；Engine 只依赖这个接口。 */
export interface VultroPlatform {
  /** 部署 / 团队 / 项目标识；由平台注入，不能由用户请求覆盖。 */
  readonly deploymentId: string;
  readonly teamId: string;
  readonly projectId: string;
  readonly teamSlug: string;
  readonly projectSlug: string;

  /** 遥测写入；托管实现通过 Service Binding 发 RPC。 */
  telemetry: TelemetrySink;
}

/** 遥测 sink；Engine 只调用这两个方法。 */
export interface TelemetrySink {
  recordCall(metric: ExecutionMetric): void;
  recordCron(run: CronRunRecord): void;
  /** 请求结束时 flush；ServiceBindingPlatform 在这里发 RPC。 */
  flush?(): void | Promise<void>;
}
