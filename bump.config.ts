import { defineConfig } from "bumpp";

/**
 * bumpp 版本发布配置。
 *
 * 本仓库是 Bun workspaces monorepo：`recursive` 会把根、`packages/*`、
 * `apps/*`、`plays/*` 的 version 一起提升到同一个版本，保证内部
 * `workspace:*` 依赖在发布时能解析到同一版本。
 *
 * `execute` 在改完版本、提交之前执行：用 `bun install --lockfile-only`
 * 更新 `bun.lock` 并把它加入暂存区，避免 tag 指向一个 lockfile 过期的提交。
 * `push: true` 会把 release commit 和 `vX.Y.Z` tag 一起推到 origin；tag
 * 触发 `.github/workflows/release.yml` 跑测试并发布 npm。
 */
export default defineConfig({
  recursive: true,
  // 把工作区里所有已跟踪的改动一起提交：`execute` 会更新 `bun.lock`，
  // 而 bumpp 默认只提交它修改的 package.json，lockfile 会留在暂存区。
  all: true,
  commit: "chore: release v{version}",
  tag: "v{version}",
  push: true,
  execute: "bun run release:lock",
});
