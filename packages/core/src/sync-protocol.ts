/**
 * ============================================================================
 * Minimal implementation of the Convex sync protocol (WebSocket)
 * ============================================================================
 *
 * The official `convex` client connects to:
 *
 *   ws(s)://<host>/api/<clientVersion>/sync
 *
 * Once connected the client sends:
 *   1. `Connect`         -- carries sessionId / maxObservedTimestamp;
 *   2. `ModifyQuerySet`  -- adds or removes subscribed queries;
 *   3. `Mutation`        -- submits mutations over WebSocket;
 *   4. `Action`          -- executes actions over WebSocket;
 *   5. `Authenticate`    -- authentication (accepted without signature checks for now).
 *
 * The server returns:
 *   - `Transition`        -- query result changes + version advancement;
 *   - `MutationResponse`  -- mutation result;
 *   - `ActionResponse`    -- action result;
 *   - `Ping`              -- keepalive.
 *
 * A version number has three parts:
 *   `{ querySet, ts, identity }`
 *   - querySet: version of the client's subscription set, driven by its own ModifyQuerySet;
 *   - ts      : database commit timestamp (u64, base64-encoded);
 *   - identity: authenticated identity version.
 *
 * The client strictly verifies that each Transition's `startVersion` matches its local
 * version, so the server must maintain each connection's version in order.
 */

/** Protocol version object. */
export interface SyncVersion {
  querySet: number;
  /** Base64 representation of a u64, matching the Convex client. */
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
  /** Present only on success; the commit timestamp of this mutation. */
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
 * Encode a plain number as a u64 Base64 value in the Convex protocol.
 *
 * Convex uses 8-byte little-endian signed/unsigned integers (timestamps are far below 2^63,
 * so the two are equivalent). We use `setBigUint64(..., true)` here.
 */
export function encodeU64(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Cannot encode invalid u64 value: ${value}`);
  }
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setBigUint64(0, BigInt(Math.floor(value)), true);
  return base64EncodeBytes(new Uint8Array(buffer));
}

/** Decode a Convex protocol u64 from Base64. */
export function decodeU64(value: string | undefined | null): number {
  if (!value) return 0;
  const bytes = base64DecodeBytes(value);
  if (bytes.byteLength !== 8) {
    throw new Error(`Expected 8 bytes for u64, got ${bytes.byteLength}`);
  }
  return Number(new DataView(bytes.buffer).getBigUint64(0, true));
}

/** Initial version; a fresh connection's local version is always 0/0/0. */
export function initialVersion(): SyncVersion {
  return { querySet: 0, ts: encodeU64(0), identity: 0 };
}

/** Creates a new version from the current one that only advances ts. */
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
