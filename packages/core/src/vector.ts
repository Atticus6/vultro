/**
 * ============================================================================
 * Convex 向量索引
 * ============================================================================
 *
 * Convex 用户代码：
 *
 * ```ts
 * const results = await ctx.vectorSearch("documents", "by_embedding", {
 *   vector: [0.1, 0.2, 0.3],
 *   limit: 10,
 *   filter: (q) => q.eq("channel", "general"),
 * });
 * ```
 *
 * 这里实现本地持久化向量索引：vectorField 的数值数组写入
 * `_vultro_vector_entries`，查询时按 cosine similarity 排序。Vectorize
 * 外部索引可以通过同样的 query 形状接入，但当前默认使用本地索引。
 */

import { convexToJson } from "./values.ts";
import type { Doc, Expression } from "./database.ts";
import type { VectorIndexInfo } from "./schema.ts";

/** Cloudflare Vectorize binding 的最小结构；便于测试注入 fake。 */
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
 * 通过 Cloudflare HTTP API 访问 Vectorize。
 *
 * 本地 `cf dev` 的 Vectorize binding 会报 "needs to be run remotely"；
 * 这个适配器让本地也能用真实账号验证同一套 upsert / query 逻辑。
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
        body:
          typeof body === "string"
            ? body
            : JSON.stringify(body),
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
    // Vectorize v2 upsert 使用 NDJSON，而不是 {"vectors": [...]}。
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

/** 从文档读取向量字段；不是合法数字数组时返回 null。 */
export function documentVector(
  index: VectorIndexInfo,
  document: Doc,
): number[] | null {
  const raw = document[index.vectorField];
  if (!Array.isArray(raw)) return null;
  if (raw.length !== index.dimensions) return null;
  if (!raw.every((value) => typeof value === "number" && Number.isFinite(value))) {
    return null;
  }
  return raw as number[];
}

/** 校验用户传入的查询向量，维度必须和 schema 一致。 */
export function normalizeQueryVector(
  index: VectorIndexInfo,
  vector: unknown,
): number[] {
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

/** 计算 cosine similarity；零向量返回 0，避免除零。 */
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

/** 向量条目的近似字节数，用于 usageStats.vectorIndexReadBytes。 */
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
 * `ctx.vectorSearch` 的 filter 构造器。
 *
 * Convex 的向量过滤写法是 `q.eq("channel", "general")`，第一个参数是字段名；
 * 这与普通 `QueryBuilder.filter` 的 `q.eq(q.field(...), ...)` 不同，因此这里
 * 提供单独的构造器，同时兼容显式 `q.field(...)`。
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
      left: vectorValueExpression(
        typeof left === "string" ? this.field(left) : left,
      ),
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

/** 执行用户的 vectorSearch filter 回调。 */
export function buildVectorFilter(
  callback: (builder: VectorFilterBuilder) => Expression | boolean,
): Expression | boolean {
  return callback(new VectorFilterBuilder());
}

/** 向量结果排序：score 降序，score 相同按文档 ID 稳定排序。 */
export function compareVectorResults(
  a: { _id: string; _score: number },
  b: { _id: string; _score: number },
): number {
  if (a._score !== b._score) return b._score - a._score;
  return a._id.localeCompare(b._id);
}

/** 把向量编码成可持久化 JSON。 */
export function encodeVector(vector: number[]): string {
  return JSON.stringify(convexToJson(vector));
}

/** 从持久化 JSON 解码向量；损坏时返回 null。 */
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
