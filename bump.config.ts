import { defineConfig } from "bumpp";

/**
 * bumpp release configuration.
 *
 * This repository is a Bun workspaces monorepo: `recursive` bumps the version
 * of the root, `packages/*`, `apps/*` and `plays/*` to the same version, so the
 * internal `workspace:*` dependencies resolve to the same version at publish
 * time.
 *
 * `execute` runs after the versions are bumped and before the commit: it uses
 * `bun install --lockfile-only` to update `bun.lock` and stages it, so the tag
 * never points at a commit with a stale lockfile. `push: true` pushes the
 * release commit and the `vX.Y.Z` tag to origin together; the tag triggers
 * `.github/workflows/release.yml` to run the tests and publish to npm.
 */
export default defineConfig({
  recursive: true,
  // Commit every tracked change in the workspace together: `execute` updates
  // `bun.lock`, but bumpp only commits the package.json files it changed by
  // default, which would leave the lockfile in the staging area.
  all: true,
  commit: "chore: release v{version}",
  tag: "v{version}",
  push: true,
  execute: "bun run release:lock",
});
