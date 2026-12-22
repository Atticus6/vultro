# Changesets

本目录用于管理 `@vultro/*` 包的版本与发布，配置见 `config.json`。

## 日常发版流程

1. 完成功能改动后，在仓库根目录执行：

   ```bash
   bun changeset
   ```

   按提示选择需要发布的包和版本类型（`patch` / `minor` / `major`），生成的 changeset 文件随功能 PR 合并到 `dev`。

2. 准备发版时，开一个 `dev → main` 的 PR。合并后，`main` 的 Release 工作流会先验证代码，再运行 Changesets；有待发布的 changeset 时会创建目标为 `main` 的 Version PR，更新版本号、内部依赖范围和 `CHANGELOG.md`。推送 `dev` 不会触发发布。

3. 合并 Version PR 后，工作流执行 `bun run release`，按依赖顺序逐个运行 `bun publish --access public`，跳过已发布版本并重试首次创建包时的 npm 409 冲突；Changesets 随后生成 Git 标签，Release 工作流将标签和 GitHub Releases 发布到远端。

4. 发布完成后，通过 `main → dev` 的 PR 把版本和 changelog 更新同步回开发分支。

## 说明

- `vultro`、`@vultro/cli`、`@vultro/core`、`@vultro/nitro`、`@vultro/test` 使用 `fixed` 分组，版本号始终统一；
- 私有包不会参与版本号和 tag 发布；
- 包之间使用 `workspace:*` 引用，Changesets 在版本计算时识别 workspace 协议并联动升级依赖方，发布 tarball 时由 Bun 替换为实际版本号；
- 若只想升级特定包或独立发布，不要放进 `fixed` 分组，并在 changeset 中只选择对应包。
