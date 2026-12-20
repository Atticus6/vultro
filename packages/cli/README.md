# Vultro CLI

## `vultro dev`

```bash
cd <project>
bunx vultro dev
# 默认监听 http://127.0.0.1:3100，独立 Bun 服务，不使用 Nitro
```

- 默认端口 `3100`，可用 `--port <n>`、`--host <addr>` 覆盖；
- 启动流程：codegen 并生成 `.vultro/dev/entry.ts`，用 `Bun.build`（`target: bun`）编译为 `.vultro/dev/index.js`，再由 Bun 子进程执行该 target 文件；修改 `convex/` 后会重新构建 target 并重启子进程（热重载）；`--no-codegen` 可关闭自动 codegen；
- 直接使用 `@vultro/core` + `bun:sqlite` + `.vultro/data/convex.sqlite`（文件目录 `.vultro/data/convex.sqlite.files`）；
- 写入 `.vultro/agent/status.json` 供 `vultro mcp` 自动发现后端；
- 支持 `VULTRO_PREFIX`（或 `CONVEX_PREFIX`）挂载前缀、`CONVEX_ADMIN_TOKEN` / `VULTRO_ADMIN_TOKEN`、`CONVEX_URL`。

## `vultro build`

```bash
cd <project>
bunx vultro build
# 生成 .vultro/build/index.js（可独立运行的后端 target JS）
bun .vultro/build/index.js
```

- 构建流程：codegen 并生成 `.vultro/build/entry.ts`，用 `Bun.build`（`target: bun`）打包为 `.vultro/build/index.js`，并默认生成外置 sourcemap `.vultro/build/index.js.map`；
- 支持 `--out-dir <dir>`（默认 `.vultro/build`）、`--minify` / `--no-minify`（默认压缩）、`--sourcemap` / `--no-sourcemap`（默认生成 linked map）、`--no-codegen`、`--json`；
- 当前只支持 Bun 运行时；Cloudflare Worker 等平台请使用 `@vultro/nitro` 的 Vite/Nitro 构建；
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
   # 或 Cloudflare Worker 运行时
   bun run dev:worker
   ```

2. 确认状态文件存在且 `ready: true`、`stopped: false`：

   ```bash
   cat .vultro/agent/status.json
   ```

   `vultro mcp` 会从当前目录向上查找 `.vultro/agent/status.json`，自动使用其中的 `backendUrl`，并校验 `pid` 进程仍存活。

3. 启动 MCP server：

   ```bash
   bunx vultro mcp
   ```

## 客户端配置

在项目根目录创建或合并 `.mcp.json`，其他 MCP server 保持不变：

```json
{
  "mcpServers": {
    "vultro": {
      "command": "bunx",
      "args": ["vultro", "mcp"]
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
      "args": ["vultro", "mcp", "--writes"]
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
   bunx vultro mcp --writes --allow "todos:*"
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
- 后端不可达：检查 dev server 端口、挂载前缀（默认 `/convex`）以及 `status()` 返回的 URL。
