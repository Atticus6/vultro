import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Runs codegen from `@vultro/cli`.
 *
 * There are two execution strategies, because of how each runtime's module cache
 * behaves:
 *
 * - **Bun**: call the `generate()` API via `import("@vultro/cli/codegen")`.
 *   Bun records the result of an ESM `import()` in `require.cache`, and the CLI
 *   drops the project sources' cache entries before loading, so the next
 *   `import()` reads them from disk again. In-process calls have no startup cost
 *   and are the optimal path.
 * - **Node**: fall back to a separate `bun <cli> codegen` child process. Node's
 *   ESM cache is neither exposed nor invalidatable, so a second `import()` in a
 *   long-lived process always returns the old module (even after the file or the
 *   query string changed); only a new process yields a clean module graph. Vite's
 *   config loader, `cf dev` and `cf build` all run on Node, so this path is
 *   genuinely needed rather than an excuse to avoid the API.
 *
 * Both paths normalize the `--json` result into `CodegenRunResult`, so callers
 * never care which strategy ran.
 */

/** Status of a generated file, matching the CLI's `--json` output. */
export interface CodegenFileStatus {
  fileName: string;
  status: "created" | "updated" | "unchanged";
}

/** Structured result of one codegen run. */
export interface CodegenRunResult {
  files: CodegenFileStatus[];
  /** Files whose content actually changed (excluding `unchanged`). */
  changed: CodegenFileStatus[];
  /** Elapsed time, handy in debug logs. */
  durationMs: number;
  /** Strategy actually used, for tests and troubleshooting. */
  strategy: "api" | "process";
}

/** Arguments for a single generation. */
export interface CodegenRunOptions {
  /** Project root (the directory containing `convex/`, absolute). */
  rootDir: string;
  /** Whether to generate an explicit API module tree; passed through as `--static-api`. */
  staticApi?: boolean;
  /** Whether to generate a static DataModel; passed through as `--static-data-model`. */
  staticDataModel?: boolean;
  /** Whether to run a TypeScript check afterwards; off by default so a save is not a full check. */
  typecheck?: boolean;
  /**
   * Execution strategy:
   * - `auto` (default): the API on Bun, a child process on Node;
   * - `api`: force the in-process API (only correct on runtimes with an
   *   invalidatable module cache, such as Bun);
   * - `process`: force a child process (tests / troubleshooting).
   */
  strategy?: "auto" | "api" | "process";
  /** The `bun` executable; defaults to "bun" and can be overridden by env var or option. */
  bunBinary?: string;
  /** CLI entry; resolved from `@vultro/cli`'s package.json by default. */
  cliEntry?: string;
}

/** Whether the current process is Bun. Bun's `require.cache` can drop ESM modules. */
export function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
}

/**
 * Resolves the CLI entry file.
 *
 * `bin.vultro` in `@vultro/cli/package.json` is preferred, which works both for a
 * normally installed package and for a workspace link; when that fails it falls
 * back to a relative path inside the monorepo so things also run before
 * `bun install`.
 */
export function resolveCliEntry(): string {
  try {
    const require = createRequire(import.meta.url);
    const packageJsonPath = require.resolve("@vultro/cli/package.json");
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      bin?: string | Record<string, string>;
    };
    const bin =
      typeof packageJson.bin === "string"
        ? packageJson.bin
        : (packageJson.bin?.vultro ?? "./src/index.ts");
    return join(dirname(packageJsonPath), bin);
  } catch {
    // packages/vite-plugin/src → packages/cli/src/index.ts
    return fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
  }
}

/** Runs one codegen according to the configured strategy. */
export async function runCodegen(options: CodegenRunOptions): Promise<CodegenRunResult> {
  const strategy = options.strategy ?? "auto";
  const useApi = strategy === "api" || (strategy === "auto" && isBunRuntime());
  return useApi ? runCodegenInProcess(options) : runCodegenSubprocess(options);
}

/**
 * Calls the CLI's `generate()` API in-process.
 *
 * The dynamic `import()` makes sure the CLI source is only loaded when this path
 * actually runs: with a static import on Node the config bundler could pull the
 * CLI (and the TS modules it references) into Vite's config bundle and add
 * needless unpredictability.
 *
 * `refreshModules: true` makes the CLI drop the project sources' module cache
 * before importing user modules, otherwise a long-lived process would keep reading
 * stale versions.
 */
async function runCodegenInProcess(
  options: CodegenRunOptions,
): Promise<CodegenRunResult> {
  const [{ generate }, { defaultOptions }] = await Promise.all([
    import("@vultro/cli/codegen"),
    import("@vultro/cli/args"),
  ]);

  const startedAt = performance.now();
  const result = await generate(
    {
      ...defaultOptions(),
      command: "codegen",
      dir: options.rootDir,
      staticApi: options.staticApi ?? false,
      staticDataModel: options.staticDataModel ?? false,
      // Watch mode must disable type checking: `bun check` is a full check that
      // takes seconds, and running it on every save would ruin the editing
      // experience. Use `vultro check` when a type check is needed.
      typecheck: options.typecheck ? "try" : "disable",
    },
    { refreshModules: true },
  );

  return {
    files: result.files,
    changed: result.files.filter((file) => file.status !== "unchanged"),
    durationMs: Math.round(performance.now() - startedAt),
    strategy: "api",
  };
}

/** Child-process execution: the only way to guarantee a clean module graph on Node. */
export function runCodegenSubprocess(
  options: CodegenRunOptions,
): Promise<CodegenRunResult> {
  const args = [
    options.cliEntry ?? resolveCliEntry(),
    "codegen",
    options.rootDir,
    "--typecheck",
    options.typecheck ? "try" : "disable",
    "--json",
  ];
  if (options.staticApi) args.push("--static-api");
  if (options.staticDataModel) args.push("--static-data-model");

  const startedAt = performance.now();
  const bunBinary = options.bunBinary ?? process.env.VULTRO_BUN ?? "bun";

  return new Promise<CodegenRunResult>((resolve, reject) => {
    const child = spawn(bunBinary, args, {
      cwd: options.rootDir,
      // stdin is meaningless for the Vite process; stdout / stderr are collected to parse JSON.
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        // Disable ANSI so color escapes cannot break the `--json` parsing.
        NO_COLOR: "1",
      },
    });

    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    // `error` only fires when the process never started (bun not found, for
    // example); `close` always follows.
    child.on("error", (error) => {
      reject(
        new Error(`failed to start ${bunBinary} for vultro codegen: ${error.message}`),
      );
    });

    child.on("close", (code) => {
      const durationMs = Math.round(performance.now() - startedAt);
      const parsed = parseJsonOutput(stdout);

      if (code !== 0) {
        const message =
          parsed?.error ??
          (stderr.trim() || stdout.trim() || `vultro codegen exited with code ${code}`);
        reject(new Error(message));
        return;
      }

      if (!parsed || !Array.isArray(parsed.files)) {
        reject(
          new Error(
            `could not parse the --json output of vultro codegen: ${stdout.trim() || stderr.trim()}`,
          ),
        );
        return;
      }

      const files = parsed.files as CodegenFileStatus[];
      resolve({
        files,
        changed: files.filter((file) => file.status !== "unchanged"),
        durationMs,
        strategy: "process",
      });
    });
  });
}

/** Extracts JSON from the CLI's stdout, tolerating log lines user code printed by accident. */
function parseJsonOutput(stdout: string): {
  ok?: boolean;
  files?: unknown;
  error?: string;
} | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    return JSON.parse(stdout.slice(start, end + 1)) as {
      ok?: boolean;
      files?: unknown;
      error?: string;
    };
  } catch {
    return null;
  }
}
