/**
 * ============================================================================
 * API route prefix (shared by frontend and backend)
 * ============================================================================
 *
 * Only affects where the **backend endpoints** are mounted (`/api/*`,
 * `/_storage/*`, `/health`, the sync WebSocket); pages and static assets stay at
 * the root path `/`.
 *
 * Why a separate file: the Worker / Bun handler uses it to strip the prefix and
 * the frontend uses it to build the Convex client address. Both sides read the
 * same constant, so one edit is enough and there is no mismatch where the backend
 * is mounted at `/v` but the frontend still dials the root path.
 *
 * Set it to something like `"/v"` to enable; an empty string means no prefix.
 *
 * Note: this file is imported by both the browser and the Worker, so it must
 * contain **plain constants only** and must not import Node / DOM-specific
 * modules.
 */
export const ROUTE_PREFIX = "/v1";
