import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Integration test helper: creates temporary Convex projects under
 * `packages/vite-plugin/.tmp`.
 *
 * They live inside the repository rather than in the system temp directory
 * because user modules import `convex/values` and `@vultro/core`; Bun has to walk
 * up from the temporary project to the repository root's `node_modules`,
 * otherwise the codegen child process fails to load.
 */

const TMP_ROOT = join(import.meta.dir, "../.tmp");

const created: string[] = [];

/** Creates an empty temporary project that contains `convex/`. */
export function createTempProject(): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  const directory = mkdtempSync(join(TMP_ROOT, "project-"));
  mkdirSync(join(directory, "convex"), { recursive: true });
  created.push(directory);
  return directory;
}

/** Writes a file relative to the project root, creating parent directories. */
export function writeProjectFile(
  rootDir: string,
  relativePath: string,
  content: string,
): void {
  const target = join(rootDir, relativePath);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, content, "utf8");
}

/** Removes the temporary projects created by this test file. */
export function cleanupTempProjects(): void {
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Standard fixture: one table plus one function module. */
export function writeStandardProject(rootDir: string): void {
  writeProjectFile(
    rootDir,
    "convex/schema.ts",
    `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    body: v.string(),
  }).index("by_body", ["body"]),
});
`,
  );

  writeProjectFile(
    rootDir,
    "convex/messages.ts",
    `import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

export const send = mutation({
  args: { body: v.string() },
  handler: async (ctx, args) => ctx.db.insert("messages", { body: args.body }),
});

export const list = query({
  args: {},
  handler: async (ctx) => ctx.db.query("messages").collect(),
});
`,
  );
}
