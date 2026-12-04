# custom

自定义 `Bun.serve` 示例：复用 `@vultro/play-shared` 的同一份 `convex/` 业务
代码和 React UI，但不用 Vite 插件，而是直接组合 `@vultro/runtime-bun` 的
`createBunRuntime` + `createBunHandler`。

它和 `plays/play-bun` 的区别：

- `plays/play-bun`：Vite 前端 + Bun 子进程（开发体验与另外两个运行时一致）；
- `apps/custom`：Bun 原生 HTML 打包器 + `Bun.serve`，展示完全自定义的服务器
  编排方式。

## 运行

```bash
cd apps/custom
bun index.ts
```

默认监听 `http://0.0.0.0:3000`，数据写到 `.vultro/data.sqlite`。

前端不需要先构建：`index.html` 通过 `import index from "./index.html"` 交给
Bun 内置打包器，它会按需编译 HTML 引用的 TSX。入口是 `src/client.tsx`，
它复用 `@vultro/play-shared/src/App` 的 React 组件。

### Tailwind

Bun 的内置打包器不编译 Tailwind v4；本应用通过 `bun-plugin-tailwind` 在
`Bun.serve` 的静态资源管道里编译 `src/styles.css`。`bunfig.toml` 已配置：

```toml
[serve.static]
plugins = ["bun-plugin-tailwind"]
```

环境变量：

| 变量                    | 默认值                   | 用途                                |
| ----------------------- | ------------------------ | ----------------------------------- |
| `PORT`                  | `3000`                   | 监听端口                            |
| `HOST`                  | `0.0.0.0`                | 监听地址                            |
| `VULTRO_DATA_DIR`       | `apps/custom/.vultro`    | SQLite 数据目录                     |
| `VULTRO_DEPLOYMENT_URL` | `http://localhost:$PORT` | 生成文件 URL 用的公开地址           |
| `VULTRO_ADMIN_TOKEN`    | 未设置                   | 系统 UDF / dashboard 的 admin token |

## 验证

服务启动后，用官方 Convex 客户端跑端到端检查：

```bash
cd apps/custom
VULTRO_BUN_URL=http://localhost:3000 bun ../../packages/play-shared/scripts/e2e-bun.ts
```

覆盖 HTTP mutation / query、WebSocket 实时订阅、错误格式。

## 数据

`.vultro/` 是本地运行态目录，已加入 `.gitignore`。SQLite 文件可以直接用
`sqlite3 .vultro/data.sqlite` 查看；删除目录等于清空数据。
