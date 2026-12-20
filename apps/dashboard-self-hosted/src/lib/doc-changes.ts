import { useEffect, useRef, useState } from "react";
import type { DocumentValue } from "./system-types";

/**
 * Tracks live changes between two pages of table documents.
 *
 * The data page subscribes to `paginatedTableDocuments`, so a modification made
 * anywhere (another browser tab, a mutation, a backend job) arrives as a new
 * page object. The official Convex dashboard makes such updates visible by
 * flashing the row that appeared and the cells whose value changed; this module
 * computes exactly that diff so `routes/data.lazy.tsx` only has to apply the classes.
 */

/** What changed between two pages of documents, keyed by document id. */
export interface DocumentChanges {
  /** Documents that were not on the previous page (for example a freshly inserted row). */
  added: ReadonlySet<string>;
  /** For every document that stayed: the fields whose value changed. */
  fields: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Empty change set; a stable reference so "no changes" never causes a re-render loop. */
const NO_CHANGES: DocumentChanges = { added: new Set(), fields: new Map() };

/**
 * Compares two document pages by `_id`.
 *
 * Rules:
 * - a document that was not present before counts as "added" (a whole-row flash);
 * - a document that stayed is compared field by field, including fields that were
 *   added or removed (a `JSON.stringify` comparison covers arrays / nested objects);
 * - documents that disappeared are ignored: the row unmounts, so there is nothing
 *   left to highlight.
 */
export function diffDocuments(
  previous: readonly DocumentValue[],
  next: readonly DocumentValue[],
): DocumentChanges {
  const before = new Map(previous.map((doc) => [doc._id, doc]));
  const added = new Set<string>();
  const fields = new Map<string, ReadonlySet<string>>();

  for (const doc of next) {
    const old = before.get(doc._id);
    if (!old) {
      added.add(doc._id);
      continue;
    }
    const changed = new Set<string>();
    // Union of both key sets: a field that was removed must flash too, not just a changed one.
    for (const key of new Set([...Object.keys(old), ...Object.keys(doc)])) {
      if (!sameValue(old[key], doc[key])) changed.add(key);
    }
    if (changed.size > 0) fields.set(doc._id, changed);
  }

  return { added, fields };
}

/** Deep-ish equality for JSON documents: primitives by value, objects / arrays by serialization. */
function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right) return false;
  if (typeof left !== "object" || left === null || right === null) return false;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    // A value that cannot be serialized (cyclic) cannot be compared reliably; treat it as changed.
    return false;
  }
}

/**
 * React hook: returns the changes seen in the latest subscription update and
 * forgets them again after `durationMs`, so the flash is one-off.
 *
 * @param scope identifies the current query (table, component, page, filters,
 *   sort, page size). Switching scope is navigation, not a live update, so it
 *   clears the result and takes a fresh snapshot instead of flashing every row.
 * @param documents the current page, or `undefined` while the query is loading.
 *   A page that arrives for the first time (initial load, table switch) never
 *   flashes; only updates to a page already on screen do.
 * @param durationMs how long the caller keeps the highlight (~1.2s, close to the
 *   official dashboard's flash).
 */
export function useDocumentChanges(
  scope: string,
  documents: DocumentValue[] | undefined,
  durationMs = 1200,
): DocumentChanges {
  const [changes, setChanges] = useState<DocumentChanges>(NO_CHANGES);
  const tracked = useRef<{ scope: string; documents: DocumentValue[] | undefined }>({
    scope,
    documents,
  });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const previous = tracked.current;
    tracked.current = { scope, documents };

    // Navigation (new table / page / filter) and loading states are not live updates.
    if (
      previous.scope !== scope ||
      previous.documents === undefined ||
      documents === undefined
    ) {
      clearTimeout(timer.current);
      setChanges(NO_CHANGES);
      return;
    }
    if (previous.documents === documents) return;

    const diff = diffDocuments(previous.documents, documents);
    if (diff.added.size === 0 && diff.fields.size === 0) {
      // 内容没变的二次推送（同一笔 mutation 可能触发多条 Transition）不要清掉
      // 正在进行的闪烁；让它按 timer 自然结束，保证高亮持续满 durationMs。
      return;
    }

    setChanges(diff);
    // A later update inside the flash window restarts the timer instead of stacking timeouts.
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setChanges(NO_CHANGES), durationMs);
  }, [scope, documents, durationMs]);

  useEffect(() => () => clearTimeout(timer.current), []);

  return changes;
}
