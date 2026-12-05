#!/usr/bin/env bun
import { parseArgs, UsageError } from "./args.ts";
import { runCheck } from "./check.ts";
import { runVite } from "./run.ts";
import { mcpOptionsFromCli, runMcp } from "./mcp.ts";
import { runCodegen } from "./codegen.ts";
import { runCreateCommand, runInitCommand } from "./scaffold.ts";
import { helpText } from "./help.ts";
import { DEFAULT_LOCALE, resolveLocale, localize, setLocale } from "./i18n.ts";
import { readVersion } from "./version.ts";

/**
 * Vultro CLI 入口。
 *
 * 负责解析参数并分发到 create / init / codegen / check / dev / build / mcp；
 * 具体逻辑都在各自模块里，方便单元测试直接调用。
 */

async function main(argv: string[]): Promise<number> {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`✗ ${error.message}`);
      console.error(
        localize("Run vultro --help for usage.", "运行 vultro --help 查看用法。"),
      );
      return 2;
    }
    throw error;
  }

  // --lang 已在 parseArgs 中生效；这里再按 env 兜底，确保直接调用
  // main() 时也能得到正确语言。
  setLocale(options.lang ?? resolveLocale(process.env.VULTRO_LANG) ?? DEFAULT_LOCALE);

  if (options.command === "version") {
    console.log(`@vultro/cli ${readVersion()}`);
    return 0;
  }

  if (options.command === "help") {
    console.log(helpText(options.helpFor));
    return 0;
  }

  if (options.command === "codegen") return runCodegen(options);
  if (options.command === "check") return runCheck(options);
  if (options.command === "create") return runCreateCommand(options);
  if (options.command === "init") return runInitCommand(options);
  if (options.command === "mcp")
    return runMcp(mcpOptionsFromCli(options), readVersion());
  if (options.command === "dev") return runVite("dev", options);
  return runVite("build", options);
}

const exitCode = await main(process.argv.slice(2));
process.exit(exitCode);
