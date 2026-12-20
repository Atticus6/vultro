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
  | "env"
  | "rules"
  | "mcp"
  | "login"
  | "logout"
  | "whoami"
  | "link"
  | "unlink"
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
  /** `deploy` 透传给 cf / wrangler 的参数。 */
  passthrough: string[];
  /** `vultro dev`：是否自动 codegen；默认 true。 */
  codegen?: boolean;
  /** `vultro build --cf`：生成 wrangler.jsonc。 */
  cf: boolean;
  /** `vultro dev`：自动启动检测到的 Vite 前端。 */
  vite: boolean;
  /** `vultro deploy --cf`：跳过 build，直接部署已有产物。 */
  prebuilt: boolean;
  /** `vultro deploy --self-hosted`：走 cf / wrangler，而不是托管平台。 */
  selfHosted: boolean;
  /** `vultro deploy --prod`：部署到 production。 */
  prod: boolean;
  /** `vultro login --no-browser`：不自动打开浏览器。 */
  noBrowser: boolean;
  /** `vultro env` 的子命令；缺省为 list。 */
  envAction?: "list" | "add" | "remove" | "pull";
  /** `vultro env add NAME` 的变量名。 */
  envName?: string;
  /** `vultro env add NAME VALUE` 的值；不传时从 stdin 读取。 */
  envValue?: string;
  /** `vultro env pull [file]` 的目标文件。 */
  envFile?: string;
  /** `--yes`：非交互确认。 */
  yes: boolean;
  /** `vultro deploy --platform <url>`：上传到托管平台，不创建 Cloudflare Worker。 */
  platform?: string;
  /** 平台部署用的团队 Access Token。 */
  platformToken?: string;
  /** 平台部署的目标团队 slug。 */
  platformTeam?: string;
  /** 平台部署的目标项目 slug。 */
  platformProject?: string;
  /** 平台部署的目标部署名。 */
  platformDeployment?: string;
  /** WfP 里用户后端绑定的 R2 bucket 名。 */
  platformBucket?: string;
  /** `vultro dev`：监听端口；默认 3210。 */
  devPort?: number;
  /** `vultro dev`：监听地址；默认 127.0.0.1。 */
  devHost?: string;
  /** `vultro dev`：是否持久化；false 为内存。 */
  persist?: boolean;
  /** `vultro build`：输出目录；默认 .vultro/build。 */
  outDir?: string;
  /** `vultro build`：是否压缩。 */
  minify?: boolean;
  /** `vultro build`：是否生成 sourcemap。 */
  sourcemap?: boolean;
  /** `vultro dev`：Dashboard 地址；false 关闭。 */
  dashboardUrl?: string | false;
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
    codegen: true,
    cf: false,
    vite: true,
    prebuilt: false,
    selfHosted: false,
    prod: false,
    noBrowser: false,
    yes: false,
    devPort: 3210,
    devHost: "127.0.0.1",
    persist: true,
    outDir: ".vultro/build",
    minify: true,
    sourcemap: true,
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
      } else if (options.command === "deploy") {
        options.passthrough.push(token);
      } else if (options.command === "env") {
        if (!options.envAction) {
          options.envAction = parseEnvAction(token);
        } else if (options.envAction === "add") {
          if (options.envName === undefined) options.envName = token;
          else if (options.envValue === undefined) options.envValue = token;
          else {
            throw new UsageError(
              localize(
                "env add accepts NAME [VALUE] only",
                "env add 只接受 NAME [VALUE]",
              ),
            );
          }
        } else if (options.envAction === "remove") {
          if (options.envName === undefined) options.envName = token;
          else {
            throw new UsageError(
              localize(
                "env rm accepts one NAME",
                "env rm 只接受一个 NAME",
              ),
            );
          }
        } else if (options.envAction === "pull") {
          if (options.envFile === undefined) options.envFile = token;
          else {
            throw new UsageError(
              localize(
                "env pull accepts one file path",
                "env pull 只接受一个文件路径",
              ),
            );
          }
        } else {
          throw new UsageError(
            localize(
              "env list does not accept positional arguments",
              "env list 不接受位置参数",
            ),
          );
        }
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
        options.cf = true;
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
      case "--port": {
        if (options.command === "dev") {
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
          options.devPort = parsed;
          break;
        }
        if (options.command !== "mcp") {
          throw new UsageError(
            localize(`Unknown option: ${name}`, `未知选项：${name}`),
          );
        }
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
        break;
      }
      case "--url": {
        if (options.command !== "mcp") {
          throw new UsageError(
            localize(`Unknown option: ${name}`, `未知选项：${name}`),
          );
        }
        const value = inlineValue ?? argv[++index];
        if (!value || value.startsWith("-")) {
          throw new UsageError(
            localize("--url requires an address", "--url 需要一个地址参数"),
          );
        }
        options.mcpUrl = value;
        break;
      }
      case "--host": {
        const value = inlineValue ?? argv[++index];
        if (!value || value.startsWith("-")) {
          throw new UsageError(
            localize("--host requires an address", "--host 需要一个地址参数"),
          );
        }
        options.devHost = value;
        break;
      }
      case "--persist":
        options.persist = parseBoolean(name, inlineValue, true);
        break;
      case "--no-persist":
        options.persist = !parseBoolean(name, inlineValue, true);
        break;
      case "--no-codegen":
        options.codegen = !parseBoolean(name, inlineValue, true);
        break;
      case "--no-vite":
        options.vite = !parseBoolean(name, inlineValue, true);
        break;
      case "--vite":
        options.vite = parseBoolean(name, inlineValue, true);
        break;
      case "--prebuilt":
      case "--no-build":
        options.prebuilt = parseBoolean(name, inlineValue, true);
        break;
      case "--self-hosted":
        options.selfHosted = parseBoolean(name, inlineValue, true);
        break;
      case "--prod":
        options.prod = parseBoolean(name, inlineValue, true);
        break;
      case "--yes":
      case "-y":
        options.yes = true;
        break;
      case "--no-browser":
        options.noBrowser = true;
        break;
      case "--value": {
        const value = inlineValue ?? argv[++index];
        if (value === undefined) {
          throw new UsageError(
            localize("--value requires a value", "--value 需要一个值"),
          );
        }
        options.envValue = value;
        break;
      }
      case "--file": {
        const value = inlineValue ?? argv[++index];
        if (!value || value.startsWith("-")) {
          throw new UsageError(
            localize("--file requires a path", "--file 需要一个路径"),
          );
        }
        options.envFile = value;
        break;
      }
      case "--platform": {
        const value = inlineValue ?? argv[++index];
        if (!value || value.startsWith("-")) {
          throw new UsageError(
            localize("--platform requires a URL", "--platform 需要一个地址"),
          );
        }
        options.platform = value;
        break;
      }
      case "--token": {
        const value = inlineValue ?? argv[++index];
        if (!value || value.startsWith("-")) {
          throw new UsageError(
            localize("--token requires a value", "--token 需要一个值"),
          );
        }
        options.platformToken = value;
        break;
      }
      case "--team":
      case "--project":
      case "--deployment":
      case "--bucket": {
        const value = inlineValue ?? argv[++index];
        if (!value || value.startsWith("-")) {
          throw new UsageError(
            localize(name + " requires a value", name + " 需要一个值"),
          );
        }
        if (name === "--team") options.platformTeam = value;
        else if (name === "--project") options.platformProject = value;
        else if (name === "--deployment") options.platformDeployment = value;
        else options.platformBucket = value;
        break;
      }
      case "--build":
        options.prebuilt = !parseBoolean(name, inlineValue, true);
        break;
      case "--codegen":
        options.codegen = parseBoolean(name, inlineValue, true);
        break;
      case "--out-dir": {
        const value = inlineValue ?? argv[++index];
        if (!value || value.startsWith("-")) {
          throw new UsageError(
            localize("--out-dir requires a path", "--out-dir 需要一个目录参数"),
          );
        }
        options.outDir = value;
        break;
      }
      case "--minify":
        options.minify = parseBoolean(name, inlineValue, true);
        break;
      case "--no-minify":
        options.minify = !parseBoolean(name, inlineValue, true);
        break;
      case "--sourcemap":
        options.sourcemap = parseBoolean(name, inlineValue, true);
        break;
      case "--no-sourcemap":
        options.sourcemap = !parseBoolean(name, inlineValue, true);
        break;
      case "--dashboard-url": {
        const value = inlineValue ?? argv[++index];
        if (!value || value.startsWith("-")) {
          throw new UsageError(
            localize("--dashboard-url requires a URL", "--dashboard-url 需要一个地址"),
          );
        }
        options.dashboardUrl = value;
        break;
      }
      case "--no-dashboard":
        options.dashboardUrl = false;
        break;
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
        if (options.command === "deploy") {
          options.passthrough.push(token);
          break;
        }
        throw new UsageError(localize(`Unknown option: ${name}`, `未知选项：${name}`));
    }
  }

  return options;
}

/** Converts a string into the command enum. */
/** 归一化 `vultro env` 子命令。 */
function parseEnvAction(value: string): "list" | "add" | "remove" | "pull" {
  if (value === "ls" || value === "list") return "list";
  if (value === "add" || value === "set") return "add";
  if (value === "rm" || value === "remove" || value === "delete") return "remove";
  if (value === "pull") return "pull";
  throw new UsageError(
    localize(
      `Unknown env command: ${value} (available: ls, add, rm, pull)`,
      `未知 env 子命令：${value}（可用：ls、add、rm、pull）`,
    ),
  );
}

function parseCommand(value: string): Command {
  if (
    value === "create" ||
    value === "init" ||
    value === "codegen" ||
    value === "check" ||
    value === "dev" ||
    value === "build" ||
    value === "deploy" ||
    value === "env" ||
    value === "rules" ||
    value === "mcp" ||
    value === "login" ||
    value === "logout" ||
    value === "whoami" ||
    value === "link" ||
    value === "unlink"
  ) {
    return value;
  }
  throw new UsageError(
    localize(
      `Unknown command: ${value} (available: create, init, codegen, check, dev, build, deploy, env, rules, mcp, login, logout, whoami, link, unlink)`,
      `未知命令：${value}（可用命令：create、init、codegen、check、dev、build、deploy、env、rules、mcp、login、logout、whoami、link、unlink）`,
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
