# vultro

[English](README.md)

`vultro` 是本工作区的 CLI 入口。npm 发布包为 `@vultro/cli`。它提供 `vultro` 可执行命令，并将命令交给 `@vultro/cli`；两者使用同一套参数和行为。

## 使用

调用已发布的 CLI：

```bash
bunx --package @vultro/cli vultro help
bunx --package @vultro/cli vultro version
```

在 **Vultro 仓库的工作区**中，可以用本地 CLI 生成或运行项目。例如，从仓库根目录运行：

```bash
bun run vultro create plays/my-app --runtime bun --workspace --no-install
bun install
cd plays/my-app
bun run dev
```

给现有项目接入 Vultro 时，参照[快速开始](../../README.zh-CN.md)。

`create` 生成的项目使用 `@vultro/nitro` 一起运行前端和后端。

完整参数见 [CLI README](https://github.com/Atticus6/vultro/blob/dev/packages/cli/README.zh-CN.md)，仓库开发入口见 [Vultro 项目](https://github.com/Atticus6/vultro)。
