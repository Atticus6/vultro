import { localize, resolveLocale, setLocale, type Locale } from "./i18n.ts";

/**
 * Minimal CLI argument parsing.
 *
 * commander / yargs are deliberately avoided:
 * - The Vultro CLI has very few commands and options;
 * - Fewer dependencies mean a faster `vultro` startup;
 * - Argument errors should print our own localized messages instead of a
 *   framework's default wording.
 *
 * Supported forms:
 * - `vultro codegen`
 * - `vultro codegen --static-api --static-data-model`
 * - `vultro check --json --no-typecheck`
 * - `vultro codegen --dir apps/play`
 * - `vultro codegen --typecheck=enable`
 */

/** Commands the CLI currently supports. */
export type Command =
  | "create"
  | "init"
  | "codegen"
  | "check"
  | "dev"
  | "build"
  | "deploy"
  | "rules"
  | "mcp"
  | "help"
  | "version";

/** Project templates supported by `create`. */
export type ScaffoldTemplate = "minimal" | "todo";

/** Runtimes supported by `create` / `init`. */
export type ScaffoldRuntime = "node" | "bun" | "cloudflare";

/** Package managers supported by `create` / `init`. */
export type PackageManager = "bun" | "npm" | "pnpm" | "yarn";

/** TypeScript check policy for codegen, matching Concave's `--typecheck`. */
export type TypecheckMode = "enable" | "try" | "disable";

/** Parsed arguments. */
export interface CliOptions {
  command: Command;
  /** Project directory; defaults to the cwd and searches upward for `convex/`. */
  dir?: string;
  /** With `--help`, records which command's help to show (instead of exiting immediately). */
  helpFor?: Command;
  staticApi: boolean;
  staticDataModel: boolean;
  typecheck: TypecheckMode;
  verbose: boolean;
  json: boolean;
  fix: boolean;
  strict: boolean;
  /**
   * Runtime override for `dev` / `build` (`--cf` / `--bun` / `--node` / `--cloud`).
   *
   * Precedence: command line > vultro.config.ts > default `"node"`.
   */
  runtime?: "cloudflare" | "bun" | "node" | "cloud";
  /**
   * Arguments passed through to Vite by `dev` / `build`.
   *
   * For example `vultro dev --port 8787 --host` hands `--port 8787 --host` to
   * `vite` unchanged; the CLI does not interpret options such as port / host.
   */
  passthrough: string[];
  /**
   * `vultro mcp`: dev server port. When omitted, a running backend is
   * auto-discovered from `.vultro/agent/status.json` first.
   */
  mcpPort?: number;
  /** `vultro mcp`: backend URL (including the route prefix); overrides `--port`. */
  mcpUrl?: string;
  /** `vultro mcp`: whether to expose the `run_mutation` / `run_action` write tools. */
  mcpWrites?: boolean;
  /** `vultro mcp`: whether internal functions may be called. */
  mcpAllowInternal?: boolean;
  /** `vultro mcp`: function path allowlist (glob / prefix). */
  mcpAllow?: string[];
  /** Template for `create`; ignored by `init`. */
  template?: ScaffoldTemplate;
  /**
   * Whether to install dependencies after create / init.
   *
   * When not given explicitly: `create` does not install, `init` does.
   * Override with `--install` / `--no-install`.
   */
  install?: boolean;
  /** `create` / `init`: allow overwriting generated config files. */
  force: boolean;
  /** `vultro rules`: which harness files to write (default `claude`). */
  harness?: "claude" | "cursor" | "all" | "generic";
  /** `create` / `init`: package manager; auto-detected when omitted. */
  packageManager?: PackageManager;
  /** UI language; falls back to `VULTRO_LANG`, then English. */
  lang?: Locale;
}

/** Argument error; the entry point turns it into a localized message and exit code 2. */
export class UsageError extends Error {}

/** Default arguments. */
export function defaultOptions(): CliOptions {
  return {
    command: "help",
    staticApi: false,
    staticDataModel: false,
    typecheck: "try",
    verbose: false,
    json: false,
    fix: false,
    strict: false,
    force: false,
    harness: undefined,
    passthrough: [],
  };
}

/**
 * Parses `process.argv.slice(2)`.
 *
 * Conventions:
 * - The first non-option argument is the command;
 * - The second positional argument is the project directory (same as `--dir`);
 * - Boolean options accept both `--flag` and `--flag=true/false`;
 * - Options with a value accept `--typecheck enable` and `--typecheck=enable`.
 */
export function parseArgs(argv: string[]): CliOptions {
  const options = defaultOptions();
  const positionals: string[] = [];
  let hasCommand = false;

  // Scan for --lang first so `vultro --help --lang zh` still prints Chinese
  // help regardless of argument order; the real --lang handling stays in the
  // switch below (validation and writing options).
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === "--") break;
    const inline = token.startsWith("--lang=")
      ? token.slice("--lang=".length)
      : token === "--lang"
        ? argv[index + 1]
        : undefined;
    if (inline !== undefined) {
      const locale = resolveLocale(inline);
      if (locale) {
        setLocale(locale);
        options.lang = locale;
      }
      break;
    }
  }

  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;

    if (token === "--") {
      // Everything after `--` is passed through to dev / build.
      options.passthrough.push(...argv.slice(index + 1));
      break;
    }

    if (token === "--help" || token === "-h") {
      options.helpFor = hasCommand ? options.command : undefined;
      options.command = "help";
      return options;
    }

    if (token === "--version" || token === "-v") {
      options.command = "version";
      return options;
    }

    if (!token.startsWith("-")) {
      if (!hasCommand) {
        options.command = parseCommand(token);
        hasCommand = true;
      } else if (
        options.command === "dev" ||
        options.command === "build" ||
        options.command === "deploy"
      ) {
        // Positional arguments for dev / build go to Vite (e.g. `vultro dev 5173`).
        options.passthrough.push(token);
      } else if (options.dir === undefined) {
        options.dir = token;
      } else {
        throw new UsageError(
          localize(`Unexpected argument: ${token}`, `多余的位置参数：${token}`),
        );
      }
      continue;
    }

    const [name, inlineValue] = splitOption(token);

    switch (name) {
      case "--static-api":
      case "--static":
        options.staticApi = parseBoolean(name, inlineValue, true);
        break;
      case "--static-data-model":
        options.staticDataModel = parseBoolean(name, inlineValue, true);
        break;
      case "--verbose":
        options.verbose = parseBoolean(name, inlineValue, true);
        break;
      case "--json":
        options.json = parseBoolean(name, inlineValue, true);
        break;
      case "--fix":
        options.fix = parseBoolean(name, inlineValue, true);
        break;
      case "--force":
        options.force = parseBoolean(name, inlineValue, true);
        break;
      case "--harness": {
        const value = inlineValue ?? argv[++index];
        if (
          value !== "claude" &&
          value !== "cursor" &&
          value !== "all" &&
          value !== "generic"
        ) {
          throw new UsageError(
            localize(
              `--harness expects claude, cursor, all or generic (got "${value ?? ""}")`,
              `--harness 只接受 claude、cursor、all 或 generic（收到 "${value ?? ""}"）`,
            ),
          );
        }
        options.harness = value;
        break;
      }
      case "--install":
        options.install = parseBoolean(name, inlineValue, true);
        break;
      case "--no-install":
        options.install = !parseBoolean(name, inlineValue, true);
        break;
      case "--lang": {
        const value = inlineValue ?? argv[++index];
        const locale = resolveLocale(value);
        if (!locale) {
          throw new UsageError(
            localize("--lang must be en or zh", "--lang 只能是 en 或 zh"),
          );
        }
        options.lang = locale;
        // Takes effect immediately so later argument errors use the chosen
        // locale too.
        setLocale(locale);
        break;
      }
      case "--template": {
        const value = inlineValue ?? argv[++index];
        if (value !== "minimal" && value !== "todo") {
          throw new UsageError(
            localize(
              "--template must be minimal or todo",
              "--template 只能是 minimal 或 todo",
            ),
          );
        }
        options.template = value;
        break;
      }
      case "--runtime": {
        const value = inlineValue ?? argv[++index];
        if (value !== "node" && value !== "bun" && value !== "cloudflare") {
          throw new UsageError(
            localize(
              "--runtime must be node, bun or cloudflare",
              "--runtime 只能是 node、bun 或 cloudflare",
            ),
          );
        }
        options.runtime = value;
        break;
      }
      case "--package-manager": {
        const value = inlineValue ?? argv[++index];
        if (
          value !== "bun" &&
          value !== "npm" &&
          value !== "pnpm" &&
          value !== "yarn"
        ) {
          throw new UsageError(
            localize(
              "--package-manager must be bun, npm, pnpm or yarn",
              "--package-manager 只能是 bun、npm、pnpm 或 yarn",
            ),
          );
        }
        options.packageManager = value;
        break;
      }
      case "--strict":
        options.strict = parseBoolean(name, inlineValue, true);
        break;
      case "--cf":
      case "--cloudflare":
        options.runtime = "cloudflare";
        break;
      case "--bun":
        options.runtime = "bun";
        break;
      case "--node":
        options.runtime = "node";
        break;
      case "--cloud":
        options.runtime = "cloud";
        break;
      case "--writes":
        options.mcpWrites = parseBoolean(name, inlineValue, true);
        break;
      case "--allow-internal":
        options.mcpAllowInternal = parseBoolean(name, inlineValue, true);
        break;
      case "--allow": {
        const value = inlineValue ?? argv[++index];
        if (!value) {
          throw new UsageError(
            localize(
              "--allow requires a comma-separated pattern list",
              "--allow 需要一个模式参数（逗号分隔的函数路径）",
            ),
          );
        }
        options.mcpAllow = value
          .split(",")
          .map((pattern) => pattern.trim())
          .filter((pattern) => pattern.length > 0);
        break;
      }
      case "--port":
      case "--url": {
        // Both names collide with Vite passthrough arguments of dev / build:
        // only mcp treats them as its own options; dev / build pass them
        // through unchanged (with their value) and other commands reject them.
        if (options.command === "dev" || options.command === "build") {
          if (inlineValue !== undefined) {
            options.passthrough.push(`${name}=${inlineValue}`);
          } else {
            options.passthrough.push(name);
            const value = argv[index + 1];
            if (value !== undefined && !value.startsWith("-")) {
              options.passthrough.push(value);
              index += 1;
            }
          }
          break;
        }
        if (options.command !== "mcp") {
          throw new UsageError(
            localize(`Unknown option: ${name}`, `未知选项：${name}`),
          );
        }
        if (name === "--port") {
          const value = inlineValue ?? argv[++index];
          const parsed = Number(value);
          if (!value || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
            throw new UsageError(
              localize(
                "--port must be an integer between 1 and 65535",
                "--port 需要 1-65535 之间的整数",
              ),
            );
          }
          options.mcpPort = parsed;
        } else {
          const value = inlineValue ?? argv[++index];
          if (!value || value.startsWith("-")) {
            throw new UsageError(
              localize("--url requires an address", "--url 需要一个地址参数"),
            );
          }
          options.mcpUrl = value;
        }
        break;
      }
      case "--no-typecheck":
        // An explicit `--no-typecheck=false` keeps the default try; only true
        // disables typechecking.
        if (inlineValue === undefined || parseBoolean(name, inlineValue, true)) {
          options.typecheck = "disable";
        }
        break;
      case "--dir": {
        const value = inlineValue ?? argv[++index];
        if (!value || value.startsWith("-")) {
          throw new UsageError(
            localize("--dir requires a path", "--dir 需要一个目录参数"),
          );
        }
        options.dir = value;
        break;
      }
      case "--typecheck": {
        const value = inlineValue ?? argv[++index];
        if (value !== "enable" && value !== "try" && value !== "disable") {
          throw new UsageError(
            localize(
              "--typecheck must be enable, try or disable",
              "--typecheck 只能是 enable、try 或 disable",
            ),
          );
        }
        options.typecheck = value;
        break;
      }
      default:
        if (options.command === "dev" || options.command === "build") {
          // Vite parses its own options; the CLI only passes them through.
          options.passthrough.push(token);
          break;
        }
        throw new UsageError(localize(`Unknown option: ${name}`, `未知选项：${name}`));
    }
  }

  return options;
}

/** Converts a string into the command enum. */
function parseCommand(value: string): Command {
  if (
    value === "create" ||
    value === "init" ||
    value === "codegen" ||
    value === "check" ||
    value === "dev" ||
    value === "build" ||
    value === "deploy" ||
    value === "rules" ||
    value === "mcp"
  ) {
    return value;
  }
  throw new UsageError(
    localize(
      `Unknown command: ${value} (available: create, init, codegen, check, dev, build, deploy, rules, mcp)`,
      `未知命令：${value}（可用命令：create、init、codegen、check、dev、build、deploy、rules、mcp）`,
    ),
  );
}

/** Splits `--flag=value`. */
function splitOption(token: string): [string, string | undefined] {
  const equals = token.indexOf("=");
  if (equals === -1) return [token, undefined];
  return [token.slice(0, equals), token.slice(equals + 1)];
}

/** Parses a boolean option; the explicit form lets scripts and tests pass `--json=false`. */
function parseBoolean(
  name: string,
  value: string | undefined,
  defaultValue: boolean,
): boolean {
  if (value === undefined) return defaultValue;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new UsageError(
    localize(`${name} accepts only true/false`, `${name} 只接受 true/false`),
  );
}
