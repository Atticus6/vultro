/**
 * ============================================================================
 * Convex full-text search indexes
 * ============================================================================
 *
 * Convex user code:
 *
 * ```ts
 * ctx.db.query("messages")
 *   .withSearchIndex("search_body", (q) =>
 *     q.search("body", "hello").eq("channel", "general"),
 *   )
 *   .collect();
 * ```
 *
 * This layer implements the query semantics of `searchIndex()` from the schema:
 * - `search(field, term)` does a case-insensitive prefix token match on `searchField`;
 * - `eq(field, value)` does equality filtering on `filterFields`;
 * - results sort by match score desc, then `_creationTime` desc, for stability.
 *
 * The current implementation scans documents and computes token matches in O(table
 * size). The upside: no FTS virtual tables, and identical semantics on DO SQLite and D1;
 * later it can become a persisted inverted index without changing the QueryBuilder API.
 */

import { convexToJson, compareValuesSafe } from "./values.ts";
import type { Doc } from "./database.ts";
import type { SearchIndexInfo } from "./schema.ts";

/** A query condition constructed by `search(field, term).eq(...)`. */
export interface SearchQuery {
  index: SearchIndexInfo;
  field: string;
  term: string;
  filters: Array<{ field: string; value: unknown }>;
}

/**
 * The `q` in `withSearchIndex(name, q => q.search(...).eq(...))`.
 *
 * `search()` must be called exactly once; `eq()` may only be used on filterFields
 * declared in the schema.
 */
export class SearchIndexBuilder {
  private field?: string;
  private term?: string;
  private readonly filters: Array<{ field: string; value: unknown }> = [];

  constructor(private readonly index: SearchIndexInfo) {}

  /** Specify the search field and query; the field must be an indexed searchField. */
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

  /** Append equality filters for fields in filterFields. */
  eq(field: string, value: unknown): this {
    if (!this.index.filterFields.includes(field)) {
      throw new Error(
        `Search index "${this.index.name}" does not allow filtering on "${field}". Filter fields: ${this.index.filterFields.join(", ") || "(none)"}`,
      );
    }
    this.filters.push({ field, value });
    return this;
  }

  /** Internal to QueryBuilder: turns a builder into immutable query conditions. */
  build(): SearchQuery {
    if (!this.field || this.term === undefined) {
      throw new Error(`Search index "${this.index.name}" requires search(field, term)`);
    }
    return {
      index: this.index,
      field: this.field,
      term: this.term,
      filters: [...this.filters],
    };
  }
}

/** Splits text into lowercase Unicode tokens; search and indexing share these rules. */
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
 * Determines whether a document matches the search criteria, returning the match score
 * and the number of search-field bytes read for this call.
 *
 * Match score = the number of hits per query term in the document tokens; all query terms
 * must match. The byte count is calculated from the actual length of the searchField text
 * read and used for `searchQueryGb` metering.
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

/** Upper bound of the token prefix range: `token >= prefix AND token < upper`. */
export function searchTokenPrefixUpperBound(token: string): string {
  return `${token}\uffff`;
}

/** Turns a query term into deduplicated token prefixes for inverted index lookups. */
export function searchTokensForTerm(term: string): string[] {
  return [...new Set(tokenizeSearchText(term))];
}

/** Filter conditions in a search query; values are always encoded as Convex JSON. */
export function searchFiltersFor(
  query: SearchQuery,
): Array<{ field: string; valueJson: string }> {
  return query.filters.map((filter) => ({
    field: filter.field,
    valueJson: JSON.stringify(convexToJson(filter.value)),
  }));
}

/**
 * Build a search index entry for a document.
 *
 * - text: raw text of the searchField, used to compute read bytes;
 * - tokens: deduplicated inverted tokens;
 * - filters: normalized JSON of the filterFields, used for equality filtering.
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

/** Result order: relevance desc, then creation time desc, then id asc. */
export function compareSearchResults(
  a: { doc: Doc; score: number },
  b: { doc: Doc; score: number },
): number {
  if (a.score !== b.score) return b.score - a.score;
  const byCreation = compareValuesSafe(b.doc._creationTime, a.doc._creationTime);
  if (byCreation !== 0) return byCreation;
  return compareValuesSafe(a.doc._id, b.doc._id);
}
