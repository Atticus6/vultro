# Changesets

本目录用于管理 `@vultro/*` 包的版本与发布，配置见 `config.json`。

## 日常发版流程

1. 完成功能改动后，在仓库根目录执行：

   ```bash
   bun changeset
   ```

   按提示选择需要发布的包和版本类型（`patch` / `minor` / `major`），生成的 changeset 文件一并提交。

2. 合并到 `main` 后，GitHub Actions 会自动运行 `changeset version` 并创建 Version PR，更新各包版本号、内部依赖范围和 `CHANGELOG.md`。

3. 合并 Version PR 后，工作流执行 `bun run release`，按依赖顺序运行 `bun publish --recursive --access public` 发布尚未发布的版本。

## 说明

- 公开发布的 `@vultro/cli`、`@vultro/core`、`@vultro/test` 使用 `fixed` 分组，版本号始终统一；
- 私有包不会参与版本号和 tag 发布；
- 包之间使用 `workspace:*` 引用，Changesets 在版本计算时识别 workspace 协议并联动升级依赖方，发布 tarball 时由 Bun 替换为实际版本号；
- 若只想升级特定包或独立发布，不要放进 `fixed` 分组，并在 changeset 中只选择对应包。