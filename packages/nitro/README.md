# @vultro/nitro

在 Bun 或 Cloudflare Workers 上用 Nitro 运行项目根目录的 `convex/`。模块在构建时发现 schema、函数、组件、cron 和 HTTP actions，并把它们打进 Nitro 服务端产物。运行时由 `@vultro/core` 处理 Convex 协议：Bun preset 使用 `bun:sqlite` 与本地文件目录；Cloudflare Worker preset 自动改用 Durable Object SQLite（`ctx.storage.sql`）与 R2 存储文件。

```ts
import { defineConfig } from "nitro";

export default defineConfig({
  preset: "bun",
  modules: ["@vultro/nitro"],
});
```

可通过 `modules: [vultroNitro({ prefix: "/convex" })]` 配置挂载路径，其中 `vultroNitro` 从 `@vultro/nitro` 导入。设置后，客户端部署地址使用 `http://localhost:3000/convex`，开发时输出的 Dashboard 链接也会带上该前缀。
模块会把解析后的挂载前缀注入 Vite 客户端环境变量 `VITE_CONVEX_URL`，前端直接通过 `import.meta.env.VITE_CONVEX_URL` 获取地址，不要在业务代码里硬编码 `/convex`；外部显式设置 `VITE_CONVEX_URL` 时优先使用外部值。
开发模式启动后会写入 `.vultro/agent/status.json`（含 pid、backendUrl、ready 等），供 `vultro mcp` 自动发现后端；退出时更新为 `stopped: true`。
项目根目录没有 `convex/` 时，首次 `dev` 或 `build` 会自动创建 `convex/schema.ts`（`todos` 表）与 `convex/todos.ts`（`list` / `add` / `toggle` / `remove`），并生成 `convex/_generated/`。
构建和运行均使用 Bun。`apps/xianyu` 已接入，可在该目录执行 `bun run dev`，或执行 `bun run build` 后用 `bun run preview` 启动产物。使用 Vite + Nitro 时，package.json 的脚本要写成 `bun --bun vite dev` / `bun --bun vite build`，否则 Vite 默认在 Node 运行时里加载服务端模块，遇到 `bun:sqlite` 会报 `ERR_UNSUPPORTED_ESM_URL_SCHEME`。新增 Convex 模块或修改组件挂载配置后，重启开发服务以重新扫描。

### Cloudflare Workers

`vultroNitro()` 会检测 Nitro preset（如 `cloudflare-module`），自动为 Wrangler 配置补齐：

- Durable Object 绑定 `$DurableObject`（使用 Nitro 内置类）及 `new_sqlite_classes` migration；
- R2 bucket 绑定 `VULTRO_R2`，默认 bucket 名为 `<worker-name>-files`。

Worker 入口把 Convex HTTP / WebSocket 请求转发到同一个 `$DurableObject` 实例，DO 内用 SQLite 保存文档、文件元数据与上传凭据，文件内容写入 R2。可用 `vultroNitro({ cloudflare: { r2Binding, r2Bucket } })` 覆盖绑定名或 bucket 名；运行时也兼容 `R2` / `FILES` 绑定或任意具备 R2 方法的绑定。

```ts
import { defineConfig } from "nitro";
import { vultroNitro } from "@vultro/nitro";

export default defineConfig({
  preset: "cloudflare-module",
  modules: [vultroNitro({ prefix: "/convex" })],
});
```

- 默认配置下，官方客户端连接 Nitro 服务的根 URL。HTTP API 使用 `/api/*`，实时同步使用 `/api/:version/sync`，自定义 HTTP action 使用 `/_http/<path>`。
- `CONVEX_SQLITE_PATH` 指定 SQLite 文件，默认是启动目录下的 `.vultro/data/convex.sqlite`。填 `:memory:` 可使用临时数据库。一个文件由一个运行实例负责。
- `CONVEX_STORAGE_DIR` 指定本地文件目录，默认为 SQLite 路径加上 `.files`，例如 `.vultro/data/convex.sqlite.files`。SQLite 使用 `:memory:` 且未指定目录时，文件写入实例的临时目录，并在正常关闭时清理。旧版 SQLite 中的文件内容会在启动时迁移，现有文件 ID 和下载 URL 可继续使用。
- `CONVEX_URL` 指定外部访问地址，如 `https://app.example.com`。配置后，文件上传和下载接口会返回绝对 URL。省略时返回相对路径。
- `CONVEX_ADMIN_TOKEN` 用于 Core 的管理员鉴权。开发环境省略时，Dashboard 可以免密连接本机回环地址。生产环境使用该 token 授予 Dashboard 管理权限。

兼容范围继承自 `@vultro/core`。当前 Core 还缺少用户 JWT 的签发与校验，`@convex-dev/auth` 的登录流程需要这些能力。
