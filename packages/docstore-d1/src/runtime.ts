import type { DocumentStore } from "@vultro/core";
import { registerDocStore } from "@vultro/core/docstore";
import { AsyncCachedDocumentStore } from "@vultro/core";

/** D1 document store implementation: in-memory read cache plus async batch writes. */
registerDocStore("d1", (_runtime, context) => {
  if (!context.d1) throw new Error("d1Store requires a D1 database");
  return new AsyncCachedDocumentStore(
    context.schema,
    context.d1,
  ) as unknown as DocumentStore;
});
