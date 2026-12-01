/**
 * ============================================================================
 * Convex 全文搜索索引
 * ============================================================================
 *
 * Convex 用户代码：
 *
 * ```ts
 * ctx.db.query("messages")
 *   .withSearchIndex("search_body", (q) =>
 *     q.search("body", "hello").eq("channel", "general"),
 *   )
 *   .collect();
 * ```
 *
 * 这一层实现 schema 中 `searchIndex()` 的查询语义：
 * - `search(field, term)` 对 `searchField` 做大小写不敏感的前缀 token 匹配；
 * - `eq(field, value)` 对 `filterFields` 做等值过滤；
 * - 结果是匹配度降序，其次按 `_creationTime` 降序，保证稳定。
 *
 * 当前实现直接扫描文档并计算 token 匹配，复杂度 O(表大小)。这样做的好处是
 * 不引入 FTS 虚拟表、在 DO SQLite 与 D1 两条路径上语义完全一致；后续可以
 * 在不改变 QueryBuilder API 的前提下替换为持久化倒排索引。
 */

import { convexToJson, compareValuesSafe } from "./values.ts";
import type { Doc } from "./database.ts";
import type { SearchIndexInfo } from "./schema.ts";

/** `search(field, term).eq(...)` 构造出来的查询条件。 */
export interface SearchQuery {
  index: SearchIndexInfo;
  field: string;
  term: string;
  filters: Array<{ field: string; value: unknown }>;
}

/**
 * `withSearchIndex(name, q => q.search(...).eq(...))` 中的 q。
 *
 * `search()` 必须调用一次；`eq()` 只能用于 schema 声明的 filterFields。
 */
export class SearchIndexBuilder {
  private field?: string;
  private term?: string;
  private readonly filters: Array<{ field: string; value: unknown }> = [];

  constructor(private readonly index: SearchIndexInfo) {}

  /** 指定搜索字段与查询词；字段必须是索引的 searchField。 */
  search(field: string, term: string): this {
    if (field !== this.index.searchField) {
      throw new Error(
        `Search index "${this.index.name}" searches field "${this.index.searchField}", got "${field}"`,
      );
    }
    if (typeof term !== "string" || term.trim() === "") {
      throw new Error("search() requires a non-empty string term");
    }
    this.field = field;
    this.term = term;
    return this;
  }

  /** 对 filterFields 中的字段追加等值过滤。 */
  eq(field: string, value: unknown): this {
    if (!this.index.filterFields.includes(field)) {
      throw new Error(
        `Search index "${this.index.name}" does not allow filtering on "${field}". Filter fields: ${this.index.filterFields.join(", ") || "(none)"}`,
      );
    }
    this.filters.push({ field, value });
    return this;
  }

  /** QueryBuilder 内部使用：把 builder 转成不可变查询条件。 */
  build(): SearchQuery {
    if (!this.field || this.term === undefined) {
      throw new Error(
        `Search index "${this.index.name}" requires search(field, term)`,
      );
    }
    return {
      index: this.index,
      field: this.field,
      term: this.term,
      filters: [...this.filters],
    };
  }
}

/** 把文本拆成小写 Unicode token；搜索与索引共用同一套规则。 */
export function tokenizeSearchText(text: string): string[] {
  const matches = text.toLocaleLowerCase().match(/[\p{L}\p{N}_]+/gu);
  return matches ?? [];
}

export function fieldValue(document: Doc, field: string): unknown {
  return document[field];
}

export function asText(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

export function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(convexToJson(a)) === JSON.stringify(convexToJson(b));
}

/**
 * 判断文档是否匹配搜索条件，并返回匹配分与本次读取的搜索字段字节数。
 *
 * 匹配分 = 每个查询词在文档 token 中命中的次数；查询词必须全部命中。
 * 字节数按照实际读取的 searchField 文本长度计算，供 `searchQueryGb` 计量。
 */
export function matchSearchDocument(
  document: Doc,
  query: SearchQuery,
): { matched: boolean; score: number; bytes: number } {
  const raw = asText(fieldValue(document, query.field));
  const bytes = new TextEncoder().encode(raw).length;

  for (const filter of query.filters) {
    if (!jsonEqual(fieldValue(document, filter.field), filter.value)) {
      return { matched: false, score: 0, bytes };
    }
  }

  const queryTokens = tokenizeSearchText(query.term);
  if (queryTokens.length === 0) return { matched: false, score: 0, bytes };
  const docTokens = tokenizeSearchText(raw);
  let score = 0;
  for (const queryToken of queryTokens) {
    let hits = 0;
    for (const docToken of docTokens) {
      if (docToken.startsWith(queryToken)) hits += 1;
    }
    if (hits === 0) return { matched: false, score: 0, bytes };
    score += hits;
  }
  return { matched: true, score, bytes };
}

/** 返回 token 前缀范围的上界；用于 `token >= prefix AND token < upper`。 */
export function searchTokenPrefixUpperBound(token: string): string {
  return `${token}\uffff`;
}

/** 把查询词转成去重后的 token 前缀列表，用于倒排索引查询。 */
export function searchTokensForTerm(term: string): string[] {
  return [...new Set(tokenizeSearchText(term))];
}

/** 搜索查询中的 filter 条件；值统一编码成 Convex JSON。 */
export function searchFiltersFor(
  query: SearchQuery,
): Array<{ field: string; valueJson: string }> {
  return query.filters.map((filter) => ({
    field: filter.field,
    valueJson: JSON.stringify(convexToJson(filter.value)),
  }));
}

/**
 * 为一条文档生成搜索索引条目。
 *
 * - text：searchField 的原始文本，用于计算读取字节；
 * - tokens：去重后的倒排 token；
 * - filters：filterFields 的规范化 JSON，用于等值过滤。
 */
export function searchEntryFor(
  index: SearchIndexInfo,
  document: Doc,
): {
  text: string;
  tokens: string[];
  filters: Array<{ field: string; valueJson: string }>;
} {
  const text = asText(fieldValue(document, index.searchField));
  return {
    text,
    tokens: [...new Set(tokenizeSearchText(text))],
    filters: index.filterFields.map((field) => ({
      field,
      valueJson: JSON.stringify(convexToJson(fieldValue(document, field) ?? null)),
    })),
  };
}

/** 搜索结果排序：相关度降序，其次创建时间降序，最后 ID 升序。 */
export function compareSearchResults(
  a: { doc: Doc; score: number },
  b: { doc: Doc; score: number },
): number {
  if (a.score !== b.score) return b.score - a.score;
  const byCreation = compareValuesSafe(b.doc._creationTime, a.doc._creationTime);
  if (byCreation !== 0) return byCreation;
  return compareValuesSafe(a.doc._id, b.doc._id);
}
