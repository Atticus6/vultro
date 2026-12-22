# Vultro

[English](README.md)

Vultro 是一个 **Convex 兼容的自托管后端**。使用 Convex SDK 定义 schema 和函数，让应用随数据变化实时更新。

## 项目特点

- **沿用 Convex SDK，支持实时同步。** 编写 query、mutation、action 和 HTTP action，用 `ConvexReactClient` 订阅实时数据。
- **选择适合应用的运行环境。** Bun 和 Node.js 使用本地 SQLite 与文件目录；Cloudflare Workers 使用 Durable Object SQLite 与 R2。后端既可以嵌入 Nitro 应用，也能作为独立服务启动。
- **本地调试和测试。** 用自托管 Dashboard 浏览数据和运行函数，用页面内 DevTools 查看实时流量，或用隔离的内存后端测试函数。

## 快速开始

以下示例用 Bun 管理依赖、执行命令。后端运行时可通过 `--runtime node`、`--runtime bun` 或 `--runtime cloudflare` 选择。部署到 Node.js 或 Cloudflare Workers 时，运行环境无需安装 Bun。

### 新项目：`vultro create`

```bash
bunx --package @vultro/cli vultro create my-app --runtime node --package-manager bun --install
cd my-app
bun run dev
```

打开 Vite 打印的地址（通常为 <http://localhost:3000>）。CLI 会生成支持实时同步的 Todo 列表，后端挂在 `/convex`。

### 现有项目：`vultro init`

在项目根目录执行：

```bash
bunx --package @vultro/cli vultro init --runtime node --package-manager bun --install
```

已有 Nitro 的项目继续用原来的开发命令。其他项目执行 `bun run dev:vultro` 启动独立后端，再将前端的 Convex 客户端指向 `http://127.0.0.1:3100`。如果项目还没有 `convex/`，`init` 会添加示例函数。
