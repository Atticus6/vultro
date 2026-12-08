import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultOptions, type CliOptions } from "../src/args.ts";

/**
 * Test helpers: create temporary Convex projects under `packages/cli/.tmp`.
 *
 * They live inside the repository rather than in the system temp directory
 * because user modules import `convex/values` and `@vultro/core`, and Bun must
 * be able to walk up from the temporary project to the repo-root node_modules.
 */

const TMP_ROOT = join(import.meta.dir, "../.tmp");

const created: string[] = [];

/** Creates an empty temp directory (cleaned up by cleanupTempProjects). */
export function createTempDir(): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  const directory = mkdtempSync(join(TMP_ROOT, "dir-"));
  created.push(directory);
  return directory;
}

/** Creates an empty temp project directory (already containing convex/). */
export function createTempProject(): string {
  const directory = createTempDir();
  mkdirSync(join(directory, "convex"), { recursive: true });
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

/** Removes every temp project created by this test file. */
export function cleanupTempProjects(): void {
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Standard fixture: 2 tables + 3 function modules (with a nested directory and an internal function). */
export function writeStandardProject(rootDir: string): void {
  writeProjectFile(
    rootDir,
    "package.json",
    JSON.stringify(
      {
        name: "fixture",
        private: true,
        dependencies: { convex: "^1.49.0", "@vultro/core": "workspace:*" },
      },
      null,
      2,
    ),
  );

  writeProjectFile(
    rootDir,
    "convex/schema.ts",
    `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    body: v.string(),
    author: v.optional(v.string()),
  }).index("by_body", ["body"]),
  todos: defineTable({
    text: v.string(),
    completed: v.boolean(),
    createdAt: v.number(),
  }).index("by_createdAt", ["createdAt"]),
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

  writeProjectFile(
    rootDir,
    "convex/admin/users.ts",
    `import { query } from "../_generated/server";

export const count = query({
  args: {},
  handler: async () => 0,
});
`,
  );

  writeProjectFile(
    rootDir,
    "convex/e2e.ts",
    `import { internalMutation, internalQuery } from "./_generated/server";

export const secret = internalQuery({
  args: {},
  handler: async (ctx) => ctx.db.query("messages").collect(),
});

export const seed = internalMutation({
  args: {},
  handler: async (ctx) => ctx.db.insert("messages", { body: "seed" }),
});
`,
  );
}

/** Builds CLI arguments for tests; typechecking is off by default to keep tests fast. */
export function testOptions(
  dir: string,
  overrides: Partial<CliOptions> = {},
): CliOptions {
  return {
    ...defaultOptions(),
    command: "check",
    dir,
    typecheck: "disable",
    ...overrides,
  };
}
