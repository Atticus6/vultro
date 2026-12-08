import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CliOptions } from "./args.ts";
import { localize } from "./i18n.ts";

/**
 * Implementation of `vultro dev` / `vultro build`.
 *
 * Runtime differences (Cloudflare / Bun / Node) are decided by
 * `vultro.config.ts` and `@vultro/vite-plugin`, so the CLI only has to start
 * Vite in the app root:
 *
 * - `dev`   → `vite`
 * - `build` → `vite build`
 *
 * The project-local `node_modules/.bin/vite` is preferred, then
 * `npx --no-install vite`; only an explicit `VULTRO_BUN` falls back to
 * `bun x vite`. That keeps the CLI independent of Bun and avoids `bun x`
 * temporarily downloading a different Vite version.
 */

/** Builds the Vite arguments; `viaBun` keeps the `bun x vite` form. */
export function viteArgs(
  mode: "dev" | "build",
  passthrough: string[] = [],
  viaBun = false,
): string[] {
  const base = mode === "build" ? ["build"] : [];
  // `--bun` forces the Vite process to run on Bun; the runtime: "bun" dev
  // integration needs Bun.SQL / native WebSocket rather than Node's compat layer.
  return viaBun
    ? ["--bun", "x", "vite", ...base, ...passthrough]
    : [...base, ...passthrough];
}

/**
 * Finds the app root that holds the Vite / Vultro config.
 *
 * `findProjectDir` cannot be used (it requires a `convex/` on the current
 * directory chain): the split play apps keep `convex/` in the shared package
 * and only have `vite.config.ts` / `vultro.config.ts` themselves. This searches
 * upward for those two files; when neither exists it returns the starting
 * directory and lets Vite report the error.
 */
export function findAppDir(start = process.cwd()): string {
  const initial = resolve(start);
  let current = initial;
  while (true) {
    if (
      existsSync(join(current, "vite.config.ts")) ||
      existsSync(join(current, "vite.config.js")) ||
      existsSync(join(current, "vultro.config.ts"))
    ) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return initial;
    current = parent;
  }
}

/** Cross-platform executable name suffix. */
function binaryName(name: string): string {
  return process.platform === "win32" ? `${name}.cmd` : name;
}

/** Searches upward from the app directory for a locally installed Vite executable. */
export function findLocalVite(startDir: string): string | undefined {
  const executable = binaryName("vite");
  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, "node_modules", ".bin", executable);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** A resolved Vite launch command. */
export interface ViteCommand {
  command: string;
  args: string[];
  label: string;
}

/** Chooses how to launch Vite: local bin → npx → explicit Bun. */
export function viteCommand(
  rootDir: string,
  mode: "dev" | "build",
  passthrough: string[],
  runtime?: "cloudflare" | "bun" | "node" | "cloud",
): ViteCommand {
  // `--bun` also launches Vite with Bun directly; otherwise the runtime: "bun"
  // dev integration could not reach Bun.SQL while Vite runs on Node.
  const bun = process.env.VULTRO_BUN ?? (runtime === "bun" ? "bun" : undefined);
  if (bun) {
    return {
      command: bun,
      args: viteArgs(mode, passthrough, true),
      label: `${bun} x vite`,
    };
  }
  const local = findLocalVite(rootDir);
  if (local) {
    return { command: local, args: viteArgs(mode, passthrough), label: "vite (local)" };
  }
  return {
    command: "npx",
    args: ["--no-install", "vite", ...viteArgs(mode, passthrough)],
    label: "npx vite",
  };
}

/** Starts Vite in the app root and returns the exit code. */
export function runVite(mode: "dev" | "build", options: CliOptions): Promise<number> {
  const rootDir = findAppDir(options.dir);
  const { command, args, label } = viteCommand(
    rootDir,
    mode,
    options.passthrough,
    options.runtime,
  );

  return new Promise<number>((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: rootDir,
      stdio: "inherit",
      env: {
        ...process.env,
        // The command line wins over vultro.config.ts; the plugin reads this
        // variable.
        ...(options.runtime ? { VULTRO_RUNTIME: options.runtime } : {}),
      },
    });

    child.on("error", (error) => {
      reject(
        new Error(
          localize(
            `Failed to start Vite (${label}): ${error.message}. Make sure vite is installed, or set VULTRO_BUN to use Bun.`,
            `无法启动 Vite（${label}）：${error.message}。请确认已安装 vite，或设置 VULTRO_BUN 改用 Bun。`,
          ),
        ),
      );
    });
    child.on("close", (code) => resolvePromise(code ?? 1));
  });
}
