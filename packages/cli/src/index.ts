#!/usr/bin/env bun
import { parseArgs, UsageError } from "./args.ts";
import { runCheck } from "./check.ts";
import { runDeploy } from "./deploy.ts";
import { runRules } from "./rules.ts";
import { runVite } from "./run.ts";
import { mcpOptionsFromCli, runMcp } from "./mcp.ts";
import { runCodegen } from "./codegen.ts";
import { runCreateCommand, runInitCommand } from "./scaffold.ts";
import { helpText } from "./help.ts";
import { DEFAULT_LOCALE, resolveLocale, localize, setLocale } from "./i18n.ts";
import { readVersion } from "./version.ts";

/**
 * Vultro CLI entry point.
 *
 * Parses arguments and dispatches to create / init / codegen / check / dev /
 * build / mcp; the actual logic lives in each module so unit tests can call it
 * directly.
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

  // --lang already took effect in parseArgs; this env fallback makes sure the
  // locale is right when main() is called directly.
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
  if (options.command === "deploy") return runDeploy(options);
  if (options.command === "rules") return runRules(options);
  return runVite("build", options);
}

const exitCode = await main(process.argv.slice(2));
process.exit(exitCode);
