# play-bun

`apps/play` 的 **Bun 运行时**版本：同一份 `convex/` 业务代码，跑在
`Bun.serve` + `Bun.SQL`（SQLite 文件）上，而不是 Cloudflare Durable Objects。

## 为什么存在

Vultro 的内核（`@vultro/core`）是平台无关的：事务、查询引擎、同步协议、
HTTP API 都在核心里。`@vultro/cf` 与 `@vultro/bun` 只是两层薄适配。
`play-bun` 用来证明同一份用户函数可以在两个平台上行为一致，同时提供
一个不需要 Cloudflare 账号的本地开发 / 自托管选项。

## 运行

```bash
cd apps/play-bun
bun index.ts
```

默认监听 `http://0.0.0.0:3000`，数据写到 `.vultro/data.sqlite`。

前端不需要先构建：`index.html` 通过 `import index from "./index.html"` 交给
Bun 内置打包器，它会按需编译 HTML 引用的 TSX。入口是
`src/client.tsx`，它复用 `apps/play/src/App.tsx` 的同一份 React 组件。

### Tailwind 为什么要单独配置

Bun 的内置打包器**不编译 Tailwind v4**：`@import "tailwindcss"` 会被原样
拼进产物并警告 `invalid @ rule: @theme`，结果是页面完全没有工具类
（能看到内容，但没有任何样式）。

官方解法是 `bun-plugin-tailwind`，挂在 `Bun.serve` 的静态资源管道上。
`bunfig.toml` 已经配好：

```toml
[serve.static]
plugins = ["bun-plugin-tailwind"]
```

`src/styles.css` 是本应用的 Tailwind 入口：主题变量与
`@vultro/ui/globals.css` 逐字一致，但 `@source` 只声明 play-bun 用到的源码
（ui 包那份是相对它自己目录写的，从 play-bun 编译会扫到无关目录）。

注意：这个插件只对 `Bun.serve` 生效；`bun build` 需要另行在 `plugins`
数组里传入。

环境变量：

| 变量                    | 默认值                   | 用途                                |
| ----------------------- | ------------------------ | ----------------------------------- |
| `PORT`                  | `3000`                   | 监听端口                            |
| `HOST`                  | `0.0.0.0`                | 监听地址                            |
| `VULTRO_DATA_DIR`       | `apps/play-bun/.vultro`  | SQLite 数据目录                     |
| `VULTRO_DEPLOYMENT_URL` | `http://localhost:$PORT` | 生成文件 URL 用的公开地址           |
| `VULTRO_ADMIN_TOKEN`    | 未设置                   | 系统 UDF / dashboard 的 admin token |

## 验证

服务启动后，用官方 Convex 客户端跑端到端检查：

```bash
cd apps/play
VULTRO_BUN_URL=http://localhost:3000 bun scripts/e2e-bun.ts
```

覆盖 HTTP mutation / query、WebSocket 实时订阅、错误格式。

## 数据

`.vultro/` 是本地运行态目录，已加入 `.gitignore`。SQLite 文件可以直接用
`sqlite3 .vultro/data.sqlite` 查看；删除目录等于清空数据。
