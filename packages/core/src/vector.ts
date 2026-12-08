/**
 * ============================================================================
 * Convex vector indexes
 * ============================================================================
 *
 * Convex user code:
 *
 * ```ts
 * const results = await ctx.vectorSearch("documents", "by_embedding", {
 *   vector: [0.1, 0.2, 0.3],
 *   limit: 10,
 *   filter: (q) => q.eq("channel", "general"),
 * });
 * ```
 *
 * This implements a local persisted vector index: the numeric array of each vectorField
 * goes into `_vultro_vector_entries`, and queries sort by cosine similarity. External
 * Vectorize indexes can plug in through the same query shape, but local is the default.
 */

import { convexToJson } from "./values.ts";
import type { Doc, Expression } from "./database.ts";
import type { VectorIndexInfo } from "./schema.ts";

/** Minimal Cloudflare Vectorize binding shape, so tests can inject a fake easily. */
export interface VectorizeIndexLike {
  upsert(
    vectors: Array<{
      id: string;
      values: number[];
      metadata?: Record<string, string | number | boolean>;
      namespace?: string;
    }>,
  ): Promise<unknown>;
  deleteByIds(ids: string[]): Promise<unknown>;
  query(
    vector: number[],
    options?: {
      topK?: number;
      returnMetadata?: boolean;
      filter?: Record<string, unknown>;
      namespace?: string;
    },
  ): Promise<{
    matches: Array<{
      id: string;
      score: number;
      metadata?: Record<string, unknown>;
    }>;
  }>;
}

/**
 * Access Vectorize via the Cloudflare HTTP API.
 *
 * The local `cf dev` Vectorize binding reports "needs to be run remotely";
 * This adapter lets you verify the same upsert / query logic locally with a real account.
 */
export class HttpVectorizeIndex implements VectorizeIndexLike {
  constructor(
    private readonly options: {
      accountId: string;
      apiToken: string;
      indexName: string;
      apiBase?: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  private async request(
    path: string,
    body: unknown,
    contentType = "application/json",
  ): Promise<unknown> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const apiBase = (
      this.options.apiBase ?? "https://api.cloudflare.com/client/v4"
    ).replace(/\/+$/, "");
    const response = await fetchImpl(
      `${apiBase}/accounts/${this.options.accountId}/vectorize/v2/indexes/${encodeURIComponent(this.options.indexName)}${path}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.apiToken}`,
          "content-type": contentType,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      },
    );
    const json = (await response.json()) as {
      success?: boolean;
      result?: unknown;
      errors?: Array<{ message?: string }>;
    };
    if (!response.ok || json.success === false) {
      throw new Error(
        json.errors?.[0]?.message ?? `Vectorize HTTP request failed (${response.status})`,
      );
    }
    return json.result ?? json;
  }

  async upsert(
    vectors: Array<{
      id: string;
      values: number[];
      metadata?: Record<string, string | number | boolean>;
      namespace?: string;
    }>,
  ): Promise<unknown> {
    // Vectorize v2 upsert uses NDJSON, not {"vectors": [...]}.
    const ndjson = vectors.map((vector) => JSON.stringify(vector)).join("\n");
    return this.request("/upsert", ndjson, "application/x-ndjson");
  }

  async deleteByIds(ids: string[]): Promise<unknown> {
    return this.request("/delete_by_ids", { ids });
  }

  async query(
    vector: number[],
    options: {
      topK?: number;
      returnMetadata?: boolean;
      filter?: Record<string, unknown>;
      namespace?: string;
    } = {},
  ): Promise<{
    matches: Array<{
      id: string;
      score: number;
      metadata?: Record<string, unknown>;
    }>;
  }> {
    const result = (await this.request("/query", {
      vector,
      topK: options.topK ?? 10,
      returnMetadata: options.returnMetadata ? "all" : "none",
      returnValues: false,
      ...(options.filter ? { filter: options.filter } : {}),
      ...(options.namespace ? { namespace: options.namespace } : {}),
    })) as {
      matches?: Array<{
        id: string;
        score: number;
        metadata?: Record<string, unknown>;
      }>;
    };
    return { matches: result.matches ?? [] };
  }
}

/** Read a vector field from a document; returns null if it isn't a valid numeric array. */
export function documentVector(index: VectorIndexInfo, document: Doc): number[] | null {
  const raw = document[index.vectorField];
  if (!Array.isArray(raw)) return null;
  if (raw.length !== index.dimensions) return null;
  if (!raw.every((value) => typeof value === "number" && Number.isFinite(value))) {
    return null;
  }
  return raw as number[];
}

/** Validates the caller-supplied query vector; its dimension must match the schema. */
export function normalizeQueryVector(index: VectorIndexInfo, vector: unknown): number[] {
  if (!Array.isArray(vector)) {
    throw new Error(`vectorSearch vector must be an array of numbers`);
  }
  if (vector.length !== index.dimensions) {
    throw new Error(
      `vectorSearch vector has ${vector.length} dimensions, expected ${index.dimensions}`,
    );
  }
  if (!vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
    throw new Error("vectorSearch vector must contain only finite numbers");
  }
  return vector as number[];
}

/** Compute cosine similarity; return 0 for zero vectors to avoid division by zero. */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Approximate byte size of a vector entry, used for usageStats.vectorIndexReadBytes. */
export function vectorBytes(vector: number[]): number {
  return new TextEncoder().encode(JSON.stringify(vector)).length;
}

function vectorValueExpression(value: unknown): Expression {
  if (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    ["value", "field", "op", "and", "or", "not"].includes(
      String((value as { kind?: unknown }).kind),
    )
  ) {
    return value as Expression;
  }
  return { kind: "value", value };
}

/**
 * Filter builder for `ctx.vectorSearch`.
 *
 * Convex's vector filtering syntax is `q.eq("channel", "general")`, where the first
 * argument is the field name; This differs from a regular `QueryBuilder.filter` with
 * `q.eq(q.field(...), ...)`, so here we provide a separate builder while still supporting
 * explicit `q.field(...)`.
 */
class VectorFilterBuilder {
  field(path: string): Expression {
    return { kind: "field", path };
  }

  private binary(
    op: "eq" | "neq" | "lt" | "lte" | "gt" | "gte",
    left: unknown,
    right: unknown,
  ): Expression {
    return {
      kind: "op",
      op,
      left: vectorValueExpression(typeof left === "string" ? this.field(left) : left),
      right: vectorValueExpression(right),
    };
  }

  eq(left: unknown, right: unknown): Expression {
    return this.binary("eq", left, right);
  }

  neq(left: unknown, right: unknown): Expression {
    return this.binary("neq", left, right);
  }

  lt(left: unknown, right: unknown): Expression {
    return this.binary("lt", left, right);
  }

  lte(left: unknown, right: unknown): Expression {
    return this.binary("lte", left, right);
  }

  gt(left: unknown, right: unknown): Expression {
    return this.binary("gt", left, right);
  }

  gte(left: unknown, right: unknown): Expression {
    return this.binary("gte", left, right);
  }

  and(...expressions: Expression[]): Expression {
    return { kind: "and", expressions };
  }

  or(...expressions: Expression[]): Expression {
    return { kind: "or", expressions };
  }

  not(expression: Expression): Expression {
    return { kind: "not", expression };
  }
}

/** Executes the user's `vectorSearch` filter callback. */
export function buildVectorFilter(
  callback: (builder: VectorFilterBuilder) => Expression | boolean,
): Expression | boolean {
  return callback(new VectorFilterBuilder());
}

/** Vector result ordering: `score` descending, ties stably ordered by document ID. */
export function compareVectorResults(
  a: { _id: string; _score: number },
  b: { _id: string; _score: number },
): number {
  if (a._score !== b._score) return b._score - a._score;
  return a._id.localeCompare(b._id);
}

/** Encode a vector as persistable JSON. */
export function encodeVector(vector: number[]): string {
  return JSON.stringify(convexToJson(vector));
}

/** Decode a vector from persisted JSON; returns null if corrupt. */
export function decodeVector(value: string, dimensions: number): number[] | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== dimensions) return null;
    if (!parsed.every((item) => typeof item === "number" && Number.isFinite(item))) {
      return null;
    }
    return parsed as number[];
  } catch {
    return null;
  }
}
