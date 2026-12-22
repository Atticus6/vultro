# vultro

[English](README.md)

`vultro` 是 Vultro 的无作用域 CLI 包。它提供 `vultro` 可执行命令，并将命令交给 `@vultro/cli`；两者使用同一套参数和行为。

## 使用

在已安装依赖的 Vultro 工作区执行：

```bash
bunx vultro help
bunx vultro version
```

在 **Vultro 仓库的工作区**中，可以用本地 CLI 生成或运行项目。例如，从仓库根目录运行：

```bash
bun run vultro create plays/my-app --runtime bun --workspace --no-install
bun install
cd plays/my-app
bun run dev
```

给现有项目接入 Vultro 时，在项目根目录运行 `bunx vultro init`。

`create` 生成的项目会引用目前为私有工作区包的 `@vultro/nitro`。独立项目要能够解析生成的依赖。

完整参数见 [CLI README](https://github.com/Atticus6/vultro/blob/dev/packages/cli/README.zh-CN.md)，仓库开发入口见 [Vultro 项目](https://github.com/Atticus6/vultro)。
