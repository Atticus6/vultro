/**
 * ============================================================================
 * Convex 同步协议（WebSocket）的最小实现
 * ============================================================================
 *
 * 官方 `convex` 客户端连接地址是：
 *
 *   ws(s)://<host>/api/<clientVersion>/sync
 *
 * 连接建立后，客户端会发送：
 *   1. `Connect`         —— 携带 sessionId / maxObservedTimestamp；
 *   2. `ModifyQuerySet`  —— 增删订阅的 query；
 *   3. `Mutation`        —— 通过 WebSocket 提交 mutation；
 *   4. `Action`          —— 通过 WebSocket 执行 action；
 *   5. `Authenticate`    —— 认证（当前实现接受但不验签）。
 *
 * 服务端返回：
 *   - `Transition`        —— query 结果变化 + 版本推进；
 *   - `MutationResponse`  —— mutation 结果；
 *   - `ActionResponse`    —— action 结果；
 *   - `Ping`              —— 保活。
 *
 * 版本号由三部分组成：
 *   `{ querySet, ts, identity }`
 *   - querySet：客户端订阅集合的版本，由客户端自己的 ModifyQuerySet 驱动；
 *   - ts      ：数据库提交时间戳（u64，base64 编码）；
 *   - identity：认证身份版本。
 *
 * 客户端会严格校验每次 Transition 的 `startVersion` 与本地版本一致，
 * 因此服务端必须按顺序维护每个连接的版本。
 */

/** 协议版本对象。 */
export interface SyncVersion {
  querySet: number;
  /** u64 的 Base64 表示，与 Convex 客户端保持一致。 */
  ts: string;
  identity: number;
}

export interface ConnectMessage {
  type: "Connect";
  sessionId: string;
  maxObservedTimestamp?: string;
}

export type QuerySetModification =
  | {
      type: "Add";
      queryId: number;
      udfPath: string;
      args: unknown[];
      journal?: string;
      componentPath?: string;
    }
  | { type: "Remove"; queryId: number };

export interface ModifyQuerySetMessage {
  type: "ModifyQuerySet";
  baseVersion: number;
  newVersion: number;
  modifications: QuerySetModification[];
}

export interface MutationMessage {
  type: "Mutation";
  requestId: number;
  udfPath: string;
  args: unknown[];
  componentPath?: string;
}

export interface ActionMessage {
  type: "Action";
  requestId: number;
  udfPath: string;
  args: unknown[];
  componentPath?: string;
}

export interface AuthenticateMessage {
  type: "Authenticate";
  baseVersion: number;
  tokenType: "User" | "Admin" | "None";
  value?: string;
  impersonating?: unknown;
}

export interface EventMessage {
  type: "Event";
  eventType: string;
  event: unknown;
}

export type ClientMessage =
  | ConnectMessage
  | ModifyQuerySetMessage
  | MutationMessage
  | ActionMessage
  | AuthenticateMessage
  | EventMessage;

export type QueryResultModification =
  | {
      type: "QueryUpdated";
      queryId: number;
      value: unknown;
      logLines: string[];
      journal?: string;
    }
  | {
      type: "QueryFailed";
      queryId: number;
      errorMessage: string;
      errorData?: unknown;
      logLines: string[];
    }
  | { type: "QueryRemoved"; queryId: number };

export interface TransitionMessage {
  type: "Transition";
  startVersion: SyncVersion;
  endVersion: SyncVersion;
  modifications: QueryResultModification[];
  clientClockSkew?: number;
}

export interface MutationResponseMessage {
  type: "MutationResponse";
  requestId: number;
  success: boolean;
  result?: unknown;
  errorData?: unknown;
  logLines: string[];
  /** 仅成功时存在，表示这次 mutation 的提交时间戳。 */
  ts?: string;
}

export interface ActionResponseMessage {
  type: "ActionResponse";
  requestId: number;
  success: boolean;
  result?: unknown;
  errorData?: unknown;
  logLines: string[];
}

export interface AuthErrorMessage {
  type: "AuthError";
  error: string;
  baseVersion: number;
  authUpdateAttempted: boolean;
}

export interface FatalErrorMessage {
  type: "FatalError";
  error: string;
}

export interface PingMessage {
  type: "Ping";
}

export type ServerMessage =
  | TransitionMessage
  | MutationResponseMessage
  | ActionResponseMessage
  | AuthErrorMessage
  | FatalErrorMessage
  | PingMessage;

/**
 * 把普通数值编码成 Convex 协议的 u64 Base64。
 *
 * Convex 使用 8 字节小端有符号/无符号整数（时间戳远小于 2^63，
 * 因此两者等价）。这里用 `setBigUint64(..., true)`。
 */
export function encodeU64(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Cannot encode invalid u64 value: ${value}`);
  }
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setBigUint64(0, BigInt(Math.floor(value)), true);
  return base64EncodeBytes(new Uint8Array(buffer));
}

/** 解码 Convex 协议的 u64 Base64。 */
export function decodeU64(value: string | undefined | null): number {
  if (!value) return 0;
  const bytes = base64DecodeBytes(value);
  if (bytes.byteLength !== 8) {
    throw new Error(`Expected 8 bytes for u64, got ${bytes.byteLength}`);
  }
  return Number(new DataView(bytes.buffer).getBigUint64(0, true));
}

/** 创建初始版本（新连接时客户端本地版本总是 0/0/0）。 */
export function initialVersion(): SyncVersion {
  return { querySet: 0, ts: encodeU64(0), identity: 0 };
}

/** 基于当前版本创建“只推进 ts”的新版本。 */
export function versionWithTimestamp(
  version: SyncVersion,
  timestamp: number,
): SyncVersion {
  return {
    querySet: version.querySet,
    ts: encodeU64(Math.max(timestamp, decodeU64(version.ts))),
    identity: version.identity,
  };
}

function base64EncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64DecodeBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
