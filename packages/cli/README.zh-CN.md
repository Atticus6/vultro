# Vultro CLI

[English](README.md)

此包实现 `vultro` 命令，提供脚手架、Convex 绑定生成、独立后端和 MCP。使用 `bunx --package @vultro/cli vultro` 调用已发布的 CLI。使用 Node.js 时，当前 Nitro 依赖要求 22.22.0 或更新版本。

## `vultro create`

从已安装依赖的工作区根目录执行：

```bash
bun run vultro create plays/my-app --runtime bun --workspace --no-install
bun install
cd plays/my-app
bun run dev
```

- 模板：默认生成 `chat` 聊天室。输入昵称后可实时发送文字或图片（PNG、JPEG、GIF、WebP，每张最多 5 MB）；
- 运行时：`node`（默认，Nitro `node-server`）、`bun`（Nitro `bun`）、`cloudflare`（Nitro `cloudflare-module`）；
- 选择 Node 时，`dev`、`build` 和 `start` 可用 `node --run <script>` 执行，后端使用 `node:sqlite`；
- 选择 Cloudflare 时，`dev`、`build` 和 `typecheck` 可用 `node --run <script>` 执行，本地 Worker 由 Miniflare 运行；
- 生成 Vite + Nitro 项目结构：`nitro.config.ts` 挂载 `vultroNitro({ prefix: "/convex" })`，`vite.config.ts` 同时提供前端与 `/convex` 协议路由；
- 在 TTY 下未指定的参数会进入交互式向导（`@clack/prompts`）：依次询问项目目录、运行时、包管理器、是否立即安装依赖，目标目录非空时再确认是否覆盖；
- 非交互模式（非 TTY、`--json` 或 `--yes`）使用默认值：只写文件不安装依赖；`--install` 会按探测到的包管理器安装依赖并自动运行 codegen；
- 非空目录默认拒绝，`--force` 可覆盖生成文件；
- 默认写入依赖版本范围；在本仓库内可加 `--workspace` 使用 `workspace:*` / `catalog:`；
- 支持 `--json` 输出结构化结果。
- 生成项目级 `AGENTS.md` 和 `.agents/skills/` 下的 Vultro 开发技能。

## `vultro init`

```bash
bunx --package @vultro/cli vultro init
```

默认写入依赖版本范围；在本仓库内可加 `--workspace` 使用工作区依赖。

- 已使用 Nitro：在现有 Nitro 配置的 `modules` 中注册 `vultroNitro({ prefix: "/convex" })`，保留原有 preset、其他模块和开发命令。配置较复杂时，CLI 会提示手动合并。
- 未使用 Nitro：添加 `dev:vultro` 和 `build:vultro`；没有 Convex 源码的项目会生成聊天室后端。`bun run dev:vultro` 独立启动后端（默认 `http://127.0.0.1:3100`）；`bun run build:vultro` 构建后端到 `.vultro/build/`，可用 `vultro start` 启动产物。前端继续使用原有的开发和构建命令。
- 在终端交互运行 `vultro init` 时，独立后端可选择 Bun、Node 或 Cloudflare；已有 Nitro 的项目沿用原预设。
- 重新执行 `vultro init --runtime node`（也可用 `--bun` 或 `--cloudflare`）会同步更新脚手架生成的 `dev:vultro` 和 `build:vultro`，并保留自定义脚本。
- `init` 也会配置 `AGENTS.md` 和 Vultro 技能，已有项目规则会保留。

## `vultro rules`

运行 `vultro rules [directory]` 可单独生成或刷新 `AGENTS.md` 中的 Vultro 区块，以及 `.agents/skills/` 下的 `vultro-dev`、`vultro-functions`。不会修改项目脚本或安装依赖。自动化可用 `--json` 查看写入的文件和需要手动合并的提示。

## `vultro codegen`

`bunx --package @vultro/cli vultro codegen [directory]` 生成 `convex/_generated/`。schema、函数或组件配置变更后执行。`--typecheck try`（默认）报告错误但不阻断生成，`enable` 在类型检查失败时返回非零状态，`disable` 跳过类型检查。

## `vultro dev`

```bash
cd <project>
vultro dev --bun          # Default runtime
vultro dev --node
vultro dev --cloudflare   # Run the Worker locally with Miniflare
```

- 默认端口 `3100`，可用 `--port <n>`、`--host <addr>` 覆盖；
- 通过 Nitro 的编程式 API 启动独立后端。Nitro 负责监听 HTTP、WebSocket 和热重载；CLI 会在构建时生成 Convex 注册表，`--no-codegen` 可关闭自动 codegen；
- 也可用 `--runtime bun|node|cloudflare`。Bun 和 Node 分别使用 `bun:sqlite` 和 `node:sqlite`，默认共用 `.vultro/data/convex.sqlite`，可用 `--no-persist` 改用内存库；
- Cloudflare 使用 Durable Object SQLite 和 R2，数据写入 `.wrangler/state/v3`；此模式不支持 `--no-persist`；
- 写入 `.vultro/agent/status.json` 供 `vultro mcp` 自动发现后端；
- 支持 `VULTRO_PREFIX`（或 `CONVEX_PREFIX`）挂载前缀、`CONVEX_ADMIN_TOKEN` / `VULTRO_ADMIN_TOKEN`、`CONVEX_URL`。

## `vultro build` / `vultro start`

```bash
cd <project>
# Node.js target
vultro build --runtime node
vultro start

# Bun target
vultro build --runtime bun
vultro start --runtime bun

# Build a Cloudflare Worker
vultro build --cloudflare
```

- `vultro build` 通过 Nitro 的编程式 API 构建独立后端：Bun 使用 `bun` preset，Node 使用 `node-server`，Cloudflare 使用 `cloudflare-module`。构建命令可以在仅有 Node（≥ 22.22.0）的环境执行；
- 支持 `--runtime bun|node|cloudflare`，也支持 `--bun` / `--node` / `--cloudflare` 简写；未指定时在 Bun 下默认 `bun`，在纯 Node 下默认 `node`；
- 产物写入 `.vultro/build/`：
  - Bun：`index.js`（使用 `bun:sqlite` + Nitro 的 Bun 服务）；
  - Node：`index.mjs`（使用 `node:sqlite` + Nitro 的 Node 服务，需要 Node ≥ 22.22.0）；
  - Cloudflare：`server/index.mjs` 和 `server/wrangler.json`，包含 Durable Object SQLite 和 R2 绑定；
  - 同时写入 `.vultro/build/meta.json` 记录运行时和入口。`vultro start` 只启动 Bun 和 Node 产物；
- `vultro start [directory]` 读取 `meta.json` 自动选择对应运行时启动产物，也支持 `--runtime bun|node` 显式校验，`--port <n>` / `--host <addr>` 会传给产物（映射为 `VULTRO_PORT` / `VULTRO_HOST`）；
- `vultro build` 支持 `--out-dir <dir>`（默认 `.vultro/build`）、`--minify` / `--no-minify`（默认压缩）、`--sourcemap` / `--no-sourcemap`（默认生成 linked map）、`--no-codegen`、`--json`；
- 只有 `dev`、`build` 或 `start` 的 Bun 目标使用 Bun 运行时；
- 运行产物时可配置的环境变量：
  - `VULTRO_HOST` / `HOST`：监听地址，默认 `127.0.0.1`；
  - `VULTRO_PORT` / `PORT`：监听端口，默认 `3100`；
  - `VULTRO_PREFIX` / `CONVEX_PREFIX`：挂载前缀，默认空（也可在构建时通过同名环境变量写入产物）；
  - `VULTRO_DB_PATH` / `CONVEX_SQLITE_PATH`：SQLite 文件路径，默认 `.vultro/data/convex.sqlite`；
  - `VULTRO_STORAGE_DIR` / `CONVEX_STORAGE_DIR`：文件存储目录，默认 `<dbPath>.files`；
  - `VULTRO_ADMIN_TOKEN` / `CONVEX_ADMIN_TOKEN`：管理 token；
  - `VULTRO_URL` / `CONVEX_URL`：对外暴露的 deployment URL；
- 与 dev 不同，生产产物不会把本机或托管 Dashboard 来源视为免 token，请配置 `VULTRO_ADMIN_TOKEN` 后通过 `Authorization: Convex <token>` 访问管理接口。

## `vultro mcp`

`vultro mcp` 通过 stdio 把运行中的 Vultro dev 后端暴露为 MCP server，供 Claude Code、Cursor 等 agent 客户端调用。它本身不启动 dev server，也不直接读写数据库，而是把工具调用转发成后端 HTTP 请求。

## 前置条件

1. 先启动开发服务（Nitro 会自动写入 `.vultro/agent/status.json`）：

   ```bash
   bun dev
   # Or run the Cloudflare Worker
   bun run dev:worker
   ```

2. 确认状态文件存在且 `ready: true`、`stopped: false`：

   ```bash
   cat .vultro/agent/status.json
   ```

   `vultro mcp` 会从当前目录向上查找 `.vultro/agent/status.json`，自动使用其中的 `backendUrl`，并校验 `pid` 进程仍存活。

3. 启动 MCP server：

   ```bash
   bunx --package @vultro/cli vultro mcp
   ```

## 客户端配置

在项目根目录创建或合并 `.mcp.json`，其他 MCP server 保持不变：

```json
{
  "mcpServers": {
    "vultro": {
      "command": "bunx",
      "args": ["--package", "@vultro/cli", "vultro", "mcp"]
    }
  }
}
```

需要开启写工具时：

```json
{
  "mcpServers": {
    "vultro": {
      "command": "bunx",
      "args": ["--package", "@vultro/cli", "vultro", "mcp", "--writes"]
    }
  }
}
```

## 参数

| 参数                 | 说明                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `--url <url>`        | 直接指定后端地址（包含挂载前缀，如 `http://localhost:4000/convex`），优先于状态文件和 `--port` |
| `--port <n>`         | 指定 dev server 端口，使用 `http://localhost:<n>` 作为后端地址（默认不带前缀）                 |
| `--writes`           | 开启 `run_mutation` / `run_action` 写工具；也可用环境变量 `VULTRO_MCP_ALLOW_WRITES=1`          |
| `--allow-internal`   | 允许调用 internal 函数，默认隐藏且拒绝                                                         |
| `--allow <patterns>` | 函数白名单，逗号分隔；支持精确路径、前缀和通配符，例如 `--allow "todos:*,messages:list"`       |

后端地址解析优先级：

1. `--url`
2. `--port`
3. 向上查找到的 `.vultro/agent/status.json`（需 `ready: true`、`stopped: false` 且 pid 存活）
4. 环境变量 `VULTRO_URL`

认证：

- 设置 `VULTRO_ADMIN_TOKEN` 时，请求会带上 `Authorization: Convex <token>`。
- 本地 dev 默认不需要 token（Nitro 只接纳本机回环地址或 `https://dashboard-embedded.vultro.app` 来源）。
- 不要把 token 写入仓库或提交 `.env*`。

## 可用工具

| 工具                  | 默认可用            | 说明                                                                             |
| --------------------- | ------------------- | -------------------------------------------------------------------------------- |
| `status`              | 是                  | 检查是否找到并连上后端，返回 `{ ok, url, reachable }`；连接失败时先调用它        |
| `run_query`           | 是                  | 执行只读 query，参数 `{ name, args?, componentPath? }`，`name` 例如 `todos:list` |
| `run_mutation`        | 否（需 `--writes`） | 执行 mutation，参数同 `run_query`，例如 `todos:add`                              |
| `run_action`          | 否（需 `--writes`） | 执行 action，参数同 `run_query`                                                  |
| `list_tables`         | 是                  | 列出当前 deployment schema 中的表名                                              |
| `table_data`          | 是                  | 分页读取表文档：`{ table, limit?, cursor? }`（`limit` 默认 10，最大 200）        |
| `function_spec`       | 是                  | 列出所有 query / mutation / action 的路径、类型、可见性与是否可调用              |
| `schema`              | 是                  | 返回 deployment schema：字段、索引、searchIndex、vectorIndex                     |
| `logs`                | 是                  | 读取最近函数执行日志（最新在前），`{ limit? }` 默认 50，最大 500                 |
| `scheduled_functions` | 是                  | 列出 scheduled jobs 与 cron 任务                                                 |

## 使用示例

1. 先查看状态和后端函数：

   ```text
   status()
   function_spec()
   list_tables()
   ```

2. 读取数据：

   ```text
   run_query({ "name": "todos:list", "args": {} })
   table_data({ "table": "todos", "limit": 20 })
   schema()
   ```

3. 开启写工具后写入/修改：

   ```bash
   bunx --package @vultro/cli vultro mcp --writes --allow "todos:*"
   ```

   ```text
   run_mutation({ "name": "todos:add", "args": { "text": "buy milk" } })
   ```

4. 调试失败函数：

   ```text
   logs({ "limit": 20 })
   ```

## 返回格式与错误

工具结果统一以 JSON 文本返回：

- 成功：`{ "ok": true, ... }`
- 失败：`isError: true`，内容为 `{ "ok": false, "error": "..." }`

常见错误：

- `No running Vultro dev server found`：先启动 `bun dev`（或 `bun run dev:worker`），确认 `.vultro/agent/status.json` 为 ready 且未 stopped，或直接传 `--url` / `--port`。
- `Unknown function`：先用 `function_spec` 查看可用路径；确认模块和函数名拼写。
- `is an internal function`：internal 函数默认隐藏，需要 `--allow-internal`。
- `not in the MCP allowlist`：调整 `--allow` 白名单。
- `Write tools are disabled` / 需要写工具：用 `--writes` 重启 MCP（或设置 `VULTRO_MCP_ALLOW_WRITES=1`）。
- 后端不可达：检查 dev server 端口、挂载前缀（独立后端默认挂在根路径；Nitro 应用取决于模块配置）以及 `status()` 返回的 URL。
