#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, UsageError, type Command } from "./args.ts";
import { runCheck } from "./check.ts";
import { runVite } from "./run.ts";
import { mcpOptionsFromCli, runMcp } from "./mcp.ts";
import { runCodegen } from "./codegen.ts";

/**
 * Vultro CLI 入口。
 *
 * 只做三件事：
 * 1. 解析参数；
 * 2. 分发到 codegen / check；
 * 3. 把 UsageError 转成退出码 2，其它错误转成退出码 1。
 *
 * 具体逻辑都在 `codegen.ts` / `check.ts`，方便单元测试直接调用。
 */

async function main(argv: string[]): Promise<number> {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`✗ ${error.message}`);
      console.error("运行 vultro --help 查看用法。");
      return 2;
    }
    throw error;
  }

  if (options.command === "version") {
    console.log(`@vultro/cli ${readVersion()}`);
    return 0;
  }

  if (options.command === "help") {
    printHelp(options.helpFor);
    return 0;
  }

  if (options.command === "codegen") return runCodegen(options);
  if (options.command === "check") return runCheck(options);
  if (options.command === "mcp")
    return runMcp(mcpOptionsFromCli(options), readVersion());
  if (options.command === "dev") return runVite("dev", options);
  return runVite("build", options);
}

/** 从 package.json 读取版本号，避免硬编码后忘记同步。 */
function readVersion(): string {
  try {
    // 不要写成 `new URL("../package.json", import.meta.url)`：Vite 会把这种
    // 模式内联成 data URL，版本号会被固化进构建产物；Turbo 缓存按源码而非
    // package.json version 命中时，发布出来的 CLI 会显示旧版本。这里用路径
    // 拼接，运行时从同目录的 package.json 读取（src/ 与 dist/ 都适用）。
    const packageJsonPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    );
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      version?: string;
    };
    return packageJson.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** 打印帮助。 */
function printHelp(command?: Command): void {
  if (command === "codegen") {
    console.log(`用法：vultro codegen [目录] [选项]

生成 convex/_generated/ 下的 TypeScript 类型。

选项：
  --static-api          生成显式的 API 模块树（默认使用 ApiFromModules 推导）
  --static-data-model   从 schema 生成静态 DataModel（默认从 schema 推导）
  --typecheck <mode>    enable | try | disable（默认 try）
  --dir <path>          指定项目目录（默认当前目录，自动向上查找 convex/）
  --verbose             显示未变化的文件
  --json                输出机器可读结果
  -h, --help            显示帮助`);
    return;
  }

  if (command === "dev") {
    console.log(`用法：vultro dev [选项] [-- <vite 参数>]

在项目根目录启动 Vite dev server。运行时由 vultro.config.ts 的 runtime 决定。

选项：
  --cf                  强制使用 Cloudflare 运行时
  --bun                 强制使用 Bun 运行时
  --node                强制使用 Node 运行时（默认）
  --cloud               强制使用 Cloud（workerd）运行时
  --dir <path>          指定项目目录（默认当前目录，自动向上查找 convex/）
  <其它参数>            原样透传给 vite，例如 --port 8787、--host
  -h, --help            显示帮助`);
    return;
  }

  if (command === "build") {
    console.log(`用法：vultro build [选项] [-- <vite 参数>]

在项目根目录执行 vite build。runtime 为 bun / node 时同时产出
dist/client 与 dist/server；cloudflare 时产出 Worker 与静态资源。

选项：
  --cf                  强制使用 Cloudflare 运行时
  --bun                 强制使用 Bun 运行时
  --node                强制使用 Node 运行时（默认）
  --cloud               强制使用 Cloud（workerd）运行时
  --dir <path>          指定项目目录（默认当前目录，自动向上查找 convex/）
  <其它参数>            原样透传给 vite build
  -h, --help            显示帮助`);
    return;
  }

  if (command === "check") {
    console.log(`用法：vultro check [目录] [选项]

校验项目结构、schema、生成文件、兼容性告警与 TypeScript 类型。

选项：
  --json                输出机器可读报告
  --fix                 安全修复：重新生成过期的 convex/_generated 文件
  --no-typecheck        跳过 TypeScript 类型检查
  --strict              把警告视为错误
  --dir <path>          指定项目目录（默认当前目录，自动向上查找 convex/）
  --static-api          按静态 API 模式比较生成文件
  --static-data-model   按静态 DataModel 模式比较生成文件
  -h, --help            显示帮助`);
    return;
  }

  if (command === "mcp") {
    console.log(`用法：vultro mcp [选项]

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
  -h, --help            显示帮助

.mcp.json 示例：
  { "mcpServers": { "vultro": { "command": "vultro", "args": ["mcp"] } } }`);
    return;
  }

  console.log(`Vultro CLI ${readVersion()}

用法：vultro <command> [目录] [选项]

命令：
  codegen   生成 convex/_generated 下的 API / DataModel / 函数构建器类型
  check     校验项目结构、schema、生成文件、兼容性告警与 TypeScript 类型
  dev       在项目根目录启动 Vite dev server
  build     执行 vite build（按 runtime 生成客户端 / 服务端产物）

常用示例：
  vultro codegen
  vultro codegen --static-api --static-data-model
  vultro check
  vultro check --json --strict
  vultro check --fix
  vultro dev --port 8787
  vultro dev --bun
  vultro build --cf

运行 vultro codegen --help 或 vultro check --help 查看命令选项。`);
}

const exitCode = await main(process.argv.slice(2));
process.exit(exitCode);
