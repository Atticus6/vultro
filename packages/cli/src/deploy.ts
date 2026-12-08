import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { cloudflarePluginMajor } from "@vultro/core/config";
import type { CliOptions } from "./args.ts";
import { localize } from "./i18n.ts";

/**
 * Which deploy binary a project needs.
 *
 * The Cloudflare Vite plugin changed its output format in v2: v1 produces a
 * wrangler config (`wrangler deploy`), v2 produces a Build Output that `cf deploy`
 * uploads. Keeping this mapping pure lets the tests assert both branches without
 * spawning anything.
 */
export function deployCommand(major: 1 | 2 | undefined): {
  command: "cf" | "wrangler";
  args: string[];
} {
  // Unknown install (no plugin resolvable) keeps the historical wrangler path so an
  // older project does not suddenly require a newer CLI.
  return major === 2
    ? { command: "cf", args: ["deploy"] }
    : { command: "wrangler", args: ["deploy"] };
}

/**
 * `vultro deploy`: build and upload the Cloudflare Worker with whichever tool
 * matches the installed plugin major.
 *
 * Both binaries are expected to be on PATH (or in the project's `node_modules`),
 * matching how the generated `package.json` scripts would call them; nothing is
 * silently installed.
 */
export function runDeploy(options: CliOptions): Promise<number> {
  const rootDir = resolve(options.dir ?? process.cwd());
  const major = cloudflarePluginMajor(rootDir);
  const { command, args } = deployCommand(major);
  const local = join(rootDir, "node_modules", ".bin", command);
  const executable = existsSync(local) ? local : command;

  return new Promise<number>((resolvePromise, reject) => {
    const child = spawn(executable, [...args, ...options.passthrough], {
      cwd: rootDir,
      stdio: "inherit",
      env: process.env,
    });
    child.on("error", (error) => {
      reject(
        new Error(
          localize(
            `Failed to run ${command} (${error.message}). Install it, or run ${command} deploy manually.`,
            `无法执行 ${command}（${error.message}）。请先安装，或手动运行 ${command} deploy。`,
          ),
        ),
      );
    });
    child.on("close", (code) => resolvePromise(code ?? 1));
  });
}
