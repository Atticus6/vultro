/**
 * ============================================================================
 * Convex 同步协议（WebSocket）最小实现
 * ============================================================================
 *
 * 官方 `convex` 客户端连接：
 *
 *   ws(s)://<host>/api/<clientVersion>/sync
 *
 * 客户端 -> 服务端：Connect / ModifyQuerySet / Mutation / Action / Authenticate
 * 服务端 -> 客户端：Transition / MutationResponse / ActionResponse / Ping / FatalError / AuthError
 *
 * 版本号由三部分组成 `{ querySet, ts, identity }`：
 * - querySet：客户端订阅集的版本，由它自己的 ModifyQuerySet 推动；
 * - ts：数据库提交时间戳（u64，base64 编码）；
 * - identity：身份版本。
 *
 * 客户端会严格校验 Transition.startVersion 是否等于本地版本，所以服务端
 * 必须按顺序维护每个连接自己的版本。
 */

export interface SyncVersion {
  querySet: number;
  /** u64 的 base64 表示（与官方客户端一致）。 */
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
  /** 仅成功时出现：这次 mutation 的提交时间戳。 */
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
 * 把普通数字编码成 Convex 协议里的 u64 base64。
 *
 * 使用 8 字节小端序；时间戳远小于 2^63，因此有符号 / 无符号结果一致。
 */
export function encodeU64(value: number): string {
  // JS number 只有 53 位安全整数；超过后 BigInt(Math.floor(value)) 会丢精度，
  // 甚至把 2^64 写成 0，导致版本比较错误。
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Cannot encode invalid u64 value: ${value}`);
  }
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setBigUint64(0, BigInt(Math.floor(value)), true);
  return base64Encode(new Uint8Array(buffer));
}

/** 解码 Convex 协议里的 u64 base64。 */
export function decodeU64(value: string | undefined | null): number {
  if (!value) return 0;
  const bytes = base64Decode(value);
  if (bytes.byteLength !== 8) {
    throw new Error(`Expected 8 bytes for u64, got ${bytes.byteLength}`);
  }
  const bigint = new DataView(bytes.buffer).getBigUint64(0, true);
  if (bigint > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("u64 exceeds Number.MAX_SAFE_INTEGER");
  }
  return Number(bigint);
}

/** 新连接的初始版本：0/0/0。 */
export function initialVersion(): SyncVersion {
  return { querySet: 0, ts: encodeU64(0), identity: 0 };
}

function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64Decode(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
