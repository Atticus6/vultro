import { localize, resolveLocale, setLocale, type Locale } from "./i18n.ts";

/**
 * 极简 CLI 参数解析。
 *
 * 这里刻意不引入 commander / yargs：
 * - Vultro CLI 的命令和选项都很少；
 * - 依赖越少，`vultro` 启动越快；
 * - 参数错误时我们希望能输出项目自己的中文提示，而不是框架默认文案。
 *
 * 支持的写法：
 * - `vultro codegen`
 * - `vultro codegen --static-api --static-data-model`
 * - `vultro check --json --no-typecheck`
 * - `vultro codegen --dir apps/play`
 * - `vultro codegen --typecheck=enable`
 */

/** 当前 CLI 支持的命令。 */
export type Command =
  | "create"
  | "init"
  | "codegen"
  | "check"
  | "dev"
  | "build"
  | "mcp"
  | "help"
  | "version";

/** `create` 支持的项目模板。 */
export type ScaffoldTemplate = "minimal" | "todo";

/** `create` / `init` 支持的运行时。 */
export type ScaffoldRuntime = "node" | "bun" | "cloudflare";

/** `create` / `init` 支持的包管理器。 */
export type PackageManager = "bun" | "npm" | "pnpm" | "yarn";

/** codegen 的 TypeScript 检查策略，与 Concave 的 `--typecheck` 保持一致。 */
export type TypecheckMode = "enable" | "try" | "disable";

/** 解析后的参数。 */
export interface CliOptions {
  command: Command;
  /** 项目目录；未指定时使用当前工作目录，并自动向上查找 `convex/`。 */
  dir?: string;
  /** 当命令带有 `--help` 时，记录要展示帮助的命令（而不是立即退出）。 */
  helpFor?: Command;
  staticApi: boolean;
  staticDataModel: boolean;
  typecheck: TypecheckMode;
  verbose: boolean;
  json: boolean;
  fix: boolean;
  strict: boolean;
  /**
   * `dev` / `build` 的运行时覆盖（`--cf` / `--bun` / `--node` / `--cloud`）。
   *
   * 优先级：命令行 > vultro.config.ts > 默认 `"node"`。
   */
  runtime?: "cloudflare" | "bun" | "node" | "cloud";
  /**
   * `dev` / `build` 透传给 Vite 的参数。
   *
   * 例如 `vultro dev --port 8787 --host` 会把 `--port 8787 --host` 原样
   * 交给 `vite`，CLI 本身不解释端口 / host 等选项。
   */
  passthrough: string[];
  /**
   * `vultro mcp`：dev server 端口。缺省时优先从 `.vultro/agent/status.json`
   * 自动发现运行中的后端。
   */
  mcpPort?: number;
  /** `vultro mcp`：后端地址（含路由前缀），覆盖 `--port`。 */
  mcpUrl?: string;
  /** `vultro mcp`：是否暴露 `run_mutation` / `run_action` 写工具。 */
  mcpWrites?: boolean;
  /** `vultro mcp`：是否允许调用 internal 函数。 */
  mcpAllowInternal?: boolean;
  /** `vultro mcp`：函数路径白名单（glob / 前缀）。 */
  mcpAllow?: string[];
  /** `create` 的模板；`init` 忽略。 */
  template?: ScaffoldTemplate;
  /**
   * 是否在 create / init 后安装依赖。
   *
   * 未显式传入时：`create` 默认不安装，`init` 默认安装。用
   * `--install` / `--no-install` 覆盖。
   */
  install?: boolean;
  /** `create` / `init`：允许覆盖生成的配置文件。 */
  force: boolean;
  /** `create` / `init`：包管理器；缺省时自动检测。 */
  packageManager?: PackageManager;
  /** 界面语言；缺省时读取 `VULTRO_LANG`，最终回退英文。 */
  lang?: Locale;
}

/** 参数错误；入口层会把它转成中文提示和退出码 2。 */
export class UsageError extends Error {}

/** 默认参数。 */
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
    passthrough: [],
  };
}

/**
 * 解析 `process.argv.slice(2)`。
 *
 * 约定：
 * - 第一个非选项参数是命令；
 * - 第二个位置参数是项目目录（等价于 `--dir`）；
 * - 布尔选项支持 `--flag`，也支持 `--flag=true/false`；
 * - 需要取值的选项支持 `--typecheck enable` 与 `--typecheck=enable`。
 */
export function parseArgs(argv: string[]): CliOptions {
  const options = defaultOptions();
  const positionals: string[] = [];
  let hasCommand = false;

  // 先扫描 --lang，保证 `vultro --help --lang zh` 这种参数顺序也能输出
  // 中文帮助；正式的 --lang 处理仍在下面的 switch 里（负责校验和写 options）。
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
      // `--` 之后的全部参数透传给 dev / build。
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
      } else if (options.command === "dev" || options.command === "build") {
        // dev / build 的位置参数全部交给 Vite（例如 `vultro dev 5173`）。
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
        // 立即生效：后续参数错误也使用用户选择的语言。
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
        // 这两个名字与 dev / build 的 Vite 透传参数重名：只有 mcp 把它们
        // 当自己的选项，dev / build 原样透传（含值），其余命令报未知选项。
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
        // 显式传 `--no-typecheck=false` 时仍保持默认的 try；只有 true 才关闭。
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
          // Vite 的选项由 Vite 自己解析，CLI 只负责透传。
          options.passthrough.push(token);
          break;
        }
        throw new UsageError(localize(`Unknown option: ${name}`, `未知选项：${name}`));
    }
  }

  return options;
}

/** 把字符串转成命令枚举。 */
function parseCommand(value: string): Command {
  if (
    value === "create" ||
    value === "init" ||
    value === "codegen" ||
    value === "check" ||
    value === "dev" ||
    value === "build" ||
    value === "mcp"
  ) {
    return value;
  }
  throw new UsageError(
    localize(
      `Unknown command: ${value} (available: create, init, codegen, check, dev, build, mcp)`,
      `未知命令：${value}（可用命令：create、init、codegen、check、dev、build、mcp）`,
    ),
  );
}

/** 拆分 `--flag=value`。 */
function splitOption(token: string): [string, string | undefined] {
  const equals = token.indexOf("=");
  if (equals === -1) return [token, undefined];
  return [token.slice(0, equals), token.slice(equals + 1)];
}

/** 解析布尔选项；显式值便于脚本和测试传 `--json=false`。 */
function parseBoolean(
  name: string,
  value: string | undefined,
  defaultValue: boolean,
): boolean {
  if (value === undefined) return defaultValue;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new UsageError(`${name} 只接受 true/false`);
}
