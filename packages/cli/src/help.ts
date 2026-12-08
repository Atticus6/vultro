/**
 * CLI help text.
 *
 * The help texts are long, so they live here rather than drowning `index.ts` in
 * template strings for two languages. Each locale returns whole paragraphs
 * instead of being assembled line by line, which keeps translations easy to
 * compare side by side.
 */
import type { Command } from "./args.ts";
import { localize } from "./i18n.ts";
import { readVersion } from "./version.ts";

/** Returns the help text for a command (or for the main command). */
export function helpText(command?: Command): string {
  if (command === "create") return createHelp();
  if (command === "init") return initHelp();
  if (command === "codegen") return codegenHelp();
  if (command === "dev") return devHelp();
  if (command === "build") return buildHelp();
  if (command === "deploy") return deployHelp();
  if (command === "rules") return rulesHelp();
  if (command === "check") return checkHelp();
  if (command === "mcp") return mcpHelp();
  return mainHelp();
}

/** Help for `vultro deploy`. */
function deployHelp(): string {
  return localize(
    `Usage: vultro deploy [directory] [-- <args>]

Uploads the Cloudflare Worker. Which binary runs is decided by the installed
\`@cloudflare/vite-plugin\` major:

- v2 (>= 2.0.0-rc): \`cf deploy\` — the plugin emits a Build Output;
- v1 or unknown: \`wrangler deploy\` — the plugin writes a wrangler config.

Binaries are taken from the project's node_modules/.bin when present, otherwise
from PATH. Arguments after \`--\` are passed through unchanged.`,
    `用法：vultro deploy [目录] [-- <参数>]

上传 Cloudflare Worker。调用哪个工具由已安装的 \`@cloudflare/vite-plugin\`
主版本决定：

- v2（>= 2.0.0-rc）：\`cf deploy\`，插件产出 Build Output；
- v1 或无法识别：\`wrangler deploy\`，插件写 wrangler 配置。

二进制优先取项目 node_modules/.bin，其次取 PATH；\`--\` 之后的参数原样透传。`,
  );
}
/** Help for `vultro rules`. */
function rulesHelp(): string {
  return localize(
    `Usage: vultro rules [directory] [options]

Writes agent files for this project. The Vultro MCP server is merged into
.mcp.json, so other MCP servers stay untouched.

Options:
  --harness <target>  claude (default), cursor, all, or generic
  --force             Overwrite generated files even if you edited them

Files:
  AGENTS.md                       generated rules block (other content preserved)
  .mcp.json                       mcpServers.vultro -> \`bunx vultro mcp\`
  .claude/skills/vultro/SKILL.md  Claude Code skill
  .cursor/rules/vultro.mdc        Cursor rule (--harness cursor)

Edited skill files are left alone and the fresh copy is written next to them as
\`.new\`; pass --force to overwrite.`,
    `用法：vultro rules [目录] [选项]

为项目写 agent 文件；Vultro 的 MCP server 会合并进 .mcp.json，其他 server 保持不变。

选项：
  --harness <target>  claude（默认）、cursor、all、generic
  --force             覆盖已生成的文件（即使你改过）

文件：
  AGENTS.md                       生成的规则块（其余内容保留）
  .mcp.json                       mcpServers.vultro -> \`bunx vultro mcp\`
  .claude/skills/vultro/SKILL.md  Claude Code skill
  .cursor/rules/vultro.mdc        Cursor 规则（--harness cursor）

改过 skill 文件时不会覆盖，会在旁边写 \`.new\`；要强制覆盖加 --force。`,
  );
}

function mainHelp(): string {
  return localize(
    `Vultro CLI ${readVersion()}

Usage: vultro <command> [directory] [options]

Commands:
  create    Create a new Vultro project
  init      Add a Vultro backend to an existing project
  codegen   Generate API / DataModel / builder types under convex/_generated
  check     Validate project structure, schema, generated files and TypeScript
  dev       Start the Vite dev server
  build     Run vite build for the selected runtime
  deploy    Upload the Cloudflare Worker (cf on plugin v2, wrangler on v1)
  rules     Write agent files (AGENTS.md, MCP config, skills) for this project

Common examples:
  vultro create my-app
  vultro create my-app --template todo --runtime bun --install
  vultro init --runtime node
  vultro codegen
  vultro codegen --static-api --static-data-model
  vultro check
  vultro check --json --strict
  vultro check --fix
  vultro dev --port 8787
  vultro dev --bun
  vultro build --cf
  vultro deploy

Language:
  --lang <en|zh>       UI language (default: en, or VULTRO_LANG)

Run vultro create --help or vultro init --help for command-specific options.`,
    `Vultro CLI ${readVersion()}

用法：vultro <command> [目录] [选项]

命令：
  create    创建新的 Vultro 项目
  init      给已有项目添加 Vultro 后端
  codegen   生成 convex/_generated 下的 API / DataModel / 函数构建器类型
  check     校验项目结构、schema、生成文件、兼容性告警与 TypeScript 类型
  dev       在项目根目录启动 Vite dev server
  build     执行 vite build（按 runtime 生成客户端 / 服务端产物）
  deploy    发布 Cloudflare Worker（v2 用 cf，v1 用 wrangler）
  rules     为项目生成 agent 文件（AGENTS.md、MCP 配置、skills）

常用示例：
  vultro create my-app
  vultro create my-app --template todo --runtime bun --install
  vultro init --runtime node
  vultro codegen
  vultro codegen --static-api --static-data-model
  vultro check
  vultro check --json --strict
  vultro check --fix
  vultro dev --port 8787
  vultro dev --bun
  vultro build --cf
  vultro deploy

语言：
  --lang <en|zh>       界面语言（默认 en，也可用 VULTRO_LANG）

运行 vultro create --help 或 vultro init --help 查看命令选项。`,
  );
}

function createHelp(): string {
  return localize(
    `Usage: vultro create [directory] [options]

Create a new Vultro project. The directory must be empty (or use --force).
Generated config files can be overwritten with --force; unknown files are kept.

Options:
  --template <name>       minimal | todo (default: minimal)
  --runtime <name>        node | bun | cloudflare (default: node)
  --package-manager <pm>  bun | npm | pnpm | yarn (default: auto-detect)
  --install               Install dependencies and run codegen after scaffolding
  --force                 Allow a non-empty directory and overwrite generated files
  --lang <en|zh>          UI language (default: en)
  -h, --help              Show this help

Examples:
  vultro create my-app
  vultro create my-app --template todo --runtime bun --install
  vultro create . --runtime cloudflare --force`,
    `用法：vultro create [目录] [选项]

创建一个新的 Vultro 项目。目录为空或不存在时写入模板；非空目录默认拒绝，
可用 --force 覆盖生成的配置文件（不会删除未知文件）。

选项：
  --template <name>     minimal | todo（默认 minimal）
  --runtime <name>      node | bun | cloudflare（默认 node）
  --package-manager <pm> bun | npm | pnpm | yarn（默认自动检测）
  --install             创建后立即安装依赖并运行 codegen
  --force               允许写入非空目录，并覆盖生成的配置文件
  --lang <en|zh>        界面语言（默认 en）
  -h, --help            显示帮助

示例：
  vultro create my-app
  vultro create my-app --template todo --runtime bun --install
  vultro create . --runtime cloudflare --force`,
  );
}

function initHelp(): string {
  return localize(
    `Usage: vultro init [directory] [options]

Add Vultro backend files to an existing project: vultro.config.ts,
vite.config.ts (if missing), starter convex/ functions, package.json
dependencies and scripts, tsconfig.json (if missing) and .gitignore entries.
Existing convex/ functions are never overwritten.

Options:
  --runtime <name>        node | bun | cloudflare (default: node)
  --package-manager <pm>  bun | npm | pnpm | yarn (default: auto-detect)
  --no-install            Write files without installing dependencies
  --force                 Overwrite generated vultro.config.ts / vite.config.ts
  --lang <en|zh>          UI language (default: en)
  -h, --help              Show this help

Examples:
  vultro init
  vultro init --runtime bun
  vultro init ../existing-app --runtime cloudflare --no-install`,
    `用法：vultro init [目录] [选项]

给已有项目添加 Vultro 后端文件：vultro.config.ts、vite.config.ts（缺失时）、
convex/ 起步函数、package.json 依赖与脚本、tsconfig.json（缺失时）和
.gitignore 条目。已有的 convex/ 函数不会被覆盖。

选项：
  --runtime <name>      node | bun | cloudflare（默认 node）
  --package-manager <pm> bun | npm | pnpm | yarn（默认自动检测）
  --no-install          只写文件，不安装依赖
  --force               覆盖带生成标记的 vultro.config.ts / vite.config.ts
  --lang <en|zh>        界面语言（默认 en）
  -h, --help            显示帮助

示例：
  vultro init
  vultro init --runtime bun
  vultro init ../existing-app --runtime cloudflare --no-install`,
  );
}

function codegenHelp(): string {
  return localize(
    `Usage: vultro codegen [directory] [options]

Generate TypeScript types under convex/_generated/.

Options:
  --static-api          Generate an explicit API module tree
  --static-data-model   Generate a static DataModel from schema
  --typecheck <mode>    enable | try | disable (default: try)
  --dir <path>          Project directory (default: cwd, searches upward for convex/)
  --verbose             Show unchanged files
  --json                Print machine-readable JSON
  --lang <en|zh>        UI language (default: en)
  -h, --help            Show this help`,
    `用法：vultro codegen [目录] [选项]

生成 convex/_generated/ 下的 TypeScript 类型。

选项：
  --static-api          生成显式的 API 模块树（默认使用 ApiFromModules 推导）
  --static-data-model   从 schema 生成静态 DataModel（默认从 schema 推导）
  --typecheck <mode>    enable | try | disable（默认 try）
  --dir <path>          指定项目目录（默认当前目录，自动向上查找 convex/）
  --verbose             显示未变化的文件
  --json                输出机器可读结果
  --lang <en|zh>        界面语言（默认 en）
  -h, --help            显示帮助`,
  );
}

function devHelp(): string {
  return localize(
    `Usage: vultro dev [options] [-- <vite args>]

Start the Vite dev server in the project root. The runtime is selected by
vultro.config.ts (override with --cf / --bun / --node / --cloud).

Options:
  --cf                  Force the Cloudflare runtime
  --bun                 Force the Bun runtime
  --node                Force the Node runtime (default)
  --cloud               Force the self-hosted Cloud (workerd) runtime
  --dir <path>          Project directory (default: cwd, searches upward)
  --lang <en|zh>        UI language (default: en)
  <other args>          Passed through to Vite, e.g. --port 8787, --host
  -h, --help            Show this help`,
    `用法：vultro dev [选项] [-- <vite 参数>]

在项目根目录启动 Vite dev server。运行时由 vultro.config.ts 的 runtime 决定。

选项：
  --cf                  强制使用 Cloudflare 运行时
  --bun                 强制使用 Bun 运行时
  --node                强制使用 Node 运行时（默认）
  --cloud               强制使用 Cloud（workerd）运行时
  --dir <path>          指定项目目录（默认当前目录，自动向上查找 convex/）
  --lang <en|zh>        界面语言（默认 en）
  <其它参数>            原样透传给 vite，例如 --port 8787、--host
  -h, --help            显示帮助`,
  );
}

function buildHelp(): string {
  return localize(
    `Usage: vultro build [options] [-- <vite args>]

Run vite build in the project root. For bun / node runtimes this produces
dist/client and dist/server; for cloudflare it produces a Worker and assets.

Options:
  --cf                  Force the Cloudflare runtime
  --bun                 Force the Bun runtime
  --node                Force the Node runtime (default)
  --cloud               Force the self-hosted Cloud (workerd) runtime
  --dir <path>          Project directory (default: cwd, searches upward)
  --lang <en|zh>        UI language (default: en)
  <other args>          Passed through to vite build
  -h, --help            Show this help`,
    `用法：vultro build [选项] [-- <vite 参数>]

在项目根目录执行 vite build。runtime 为 bun / node 时同时产出
dist/client 与 dist/server；cloudflare 时产出 Worker 与静态资源。

选项：
  --cf                  强制使用 Cloudflare 运行时
  --bun                 强制使用 Bun 运行时
  --node                强制使用 Node 运行时（默认）
  --cloud               强制使用 Cloud（workerd）运行时
  --dir <path>          指定项目目录（默认当前目录，自动向上查找 convex/）
  --lang <en|zh>        界面语言（默认 en）
  <其它参数>            原样透传给 vite build
  -h, --help            显示帮助`,
  );
}

function checkHelp(): string {
  return localize(
    `Usage: vultro check [directory] [options]

Validate project structure, schema, generated files, compatibility warnings
and TypeScript types.

Options:
  --json                Print a machine-readable report
  --fix                 Regenerate stale convex/_generated files
  --no-typecheck        Skip TypeScript checking
  --strict              Treat warnings as errors
  --dir <path>          Project directory (default: cwd, searches upward)
  --static-api          Compare generated files using static API mode
  --static-data-model   Compare generated files using static DataModel mode
  --lang <en|zh>        UI language (default: en)
  -h, --help            Show this help`,
    `用法：vultro check [目录] [选项]

校验项目结构、schema、生成文件、兼容性告警与 TypeScript 类型。

选项：
  --json                输出机器可读报告
  --fix                 安全修复：重新生成过期的 convex/_generated 文件
  --no-typecheck        跳过 TypeScript 类型检查
  --strict              把警告视为错误
  --dir <path>          指定项目目录（默认当前目录，自动向上查找 convex/）
  --static-api          按静态 API 模式比较生成文件
  --static-data-model   按静态 DataModel 模式比较生成文件
  --lang <en|zh>        界面语言（默认 en）
  -h, --help            显示帮助`,
  );
}

function mcpHelp(): string {
  return localize(
    `Usage: vultro mcp [options]

Expose the backend as an MCP server over stdio (for Claude Code / Cursor and
other agents). The target is a running dev server. The URL is resolved from
--url, --port, .vultro/agent/status.json (ready:true) or VULTRO_URL.

Tools (read-only by default):
  status / run_query / list_tables / table_data / function_spec /
  schema / logs / scheduled_functions

Options:
  --writes              Also expose run_mutation / run_action
                        (or VULTRO_MCP_ALLOW_WRITES=1)
  --allow-internal      Allow internal functions
  --allow <patterns>    Function path allowlist (comma-separated, glob/prefix,
                        e.g. "messages:*")
  --port <n>            Dev server port
  --url <url>           Backend URL including route prefix, e.g. http://localhost:8788/v1
  --dir <path>          Start directory for status file discovery
  --lang <en|zh>        UI language (default: en)
  -h, --help            Show this help

.mcp.json example:
  { "mcpServers": { "vultro": { "command": "vultro", "args": ["mcp"] } } }`,
    `用法：vultro mcp [选项]

把后端作为 MCP server 暴露在 stdio 上（供 Claude Code / Cursor 等 agent 接入）。
目标是一个运行中的 dev server；后端地址按 --url → --port →
.vultro/agent/status.json（自动向上查找，需 ready:true）→ VULTRO_URL 顺序解析。

工具（默认只读）：
  status / run_query / list_tables / table_data / function_spec /
  schema / logs / scheduled_functions

选项：
  --writes              额外暴露 run_mutation / run_action 写工具
                        （也可用环境变量 VULTRO_MCP_ALLOW_WRITES=1）
  --allow-internal      允许调用 internal 函数
  --allow <patterns>    函数路径白名单（逗号分隔，支持 glob / 前缀，
                        例如 "messages:*"）
  --port <n>            dev server 端口
  --url <url>           后端地址（含路由前缀，如 http://localhost:8788/v1）
  --dir <path>          状态文件发现的起始目录
  --lang <en|zh>        界面语言（默认 en）
  -h, --help            显示帮助

.mcp.json 示例：
  { "mcpServers": { "vultro": { "command": "vultro", "args": ["mcp"] } } }`,
  );
}
