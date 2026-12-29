#!/usr/bin/env node
/** Vultro 单体 CLI 入口：当前提供 codegen、help 与 version。 */
import { parseArgs, UsageError } from "./args.ts";
import { runCodegen } from "./codegen.ts";

const VERSION = "0.2.2";

const HELP = `vultro ${VERSION}

Usage:
  vultro codegen [directory] [--typecheck enable|try|disable] [--static-api] [--static-data-model]
  vultro version
  vultro help
`;

/** 执行 CLI，返回进程退出码。 */
export async function main(argv: string[]): Promise<number> {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    const message = error instanceof UsageError ? error.message : String(error);
    console.error(`vultro: ${message}`);
    return 1;
  }
  if (options.command === "version") {
    console.log(VERSION);
    return 0;
  }
  if (options.command === "help" || options.command !== "codegen") {
    console.log(HELP);
    return options.command === "help" ? 0 : 1;
  }
  try {
    return await runCodegen(options);
  } catch (error) {
    console.error(
      `vultro codegen failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
