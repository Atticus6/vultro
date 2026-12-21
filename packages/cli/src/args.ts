import { localize, resolveLocale, setLocale, type Locale } from "./i18n.ts";

/**
 * 轻量 CLI 参数解析。
 *
 * 不引入 commander / yargs：
 * - 命令和选项很少，手写解析启动更快；
 * - 参数错误可以输出自己的中英文提示，而不是框架默认文案。
 *
 * 支持的形式：
 * - `vultro create my-app --template chat --runtime bun`
 * - `vultro codegen --static-api --static-data-model`
 * - `vultro codegen --dir apps/play --typecheck=enable`
 * - `vultro dev --port 3100 --host 127.0.0.1`
 */

/** 当前实际实现的命令集合。 */
export type Command =
  | "create"
  | "init"
  | "rules"
  | "codegen"
  | "dev"
  | "build"
  | "start"
  | "mcp"
  | "help"
  | "version";

/** `create` 的模板，目前只提供聊天室。 */
export type ScaffoldTemplate = "chat";

/** 脚手架支持的 Nitro 运行时。 */
export type ScaffoldRuntime = "node" | "bun" | "cloudflare";

/** 脚手架支持的包管理器。 */
export type PackageManager = "bun" | "npm" | "pnpm" | "yarn";

/** codegen 的 TypeScript 检查策略，与 Concave 的 `--typecheck` 保持一致。 */
export type TypecheckMode = "enable" | "try" | "disable";

/** 解析后的命令行参数。 */
export interface CliOptions {
  /** 当前执行的命令。 */
  command: Command;
  /** 项目或目标目录；未指定时由各命令决定默认值。 */
  dir?: string;
  /** `--help` 时记录用户原命令，便于后续实现命令级帮助。 */
  helpFor?: Command;
  /** codegen 使用静态 API 类型，而不是按模块推断。 */
  staticApi: boolean;
  /** codegen 使用静态数据模型类型。 */
  staticDataModel: boolean;
  /** codegen 的类型检查策略。 */
  typecheck: TypecheckMode;
  /** codegen 输出未变化文件。 */
  verbose: boolean;
  /** 输出 JSON 格式的结构化结果。 */
  json: boolean;
  /** create / init / dev / build 选择运行时；start 只支持 Bun 和 Node。 */
  runtime?: ScaffoldRuntime;
  /** dev / build 是否在构建前自动 codegen；默认 true。 */
  codegen: boolean;
  /** 非交互确认；`create` 等交互命令跳过提问并使用默认值。 */
  yes: boolean;
  /** dev / start 监听端口；dev 默认 3100，start 未指定时使用产物环境默认值。 */
  devPort?: number;
  /** dev / start 监听地址；dev 默认 127.0.0.1。 */
  devHost?: string;
  /** dev 是否把数据持久化到本地 SQLite；false 时使用内存库。 */
  persist: boolean;
  /** build 输出目录，默认 .vultro/build。 */
  outDir?: string;
  /** build 是否压缩产物；默认 true。 */
  minify: boolean;
  /** build 是否生成 sourcemap；默认 true。 */
  sourcemap: boolean;
  /** dev 打印的控制台地址；传 false 可关闭输出。 */
  dashboardUrl?: string | false;
  /** mcp 指定 dev server 端口；省略时从 status.json 自动发现。 */
  mcpPort?: number;
  /** mcp 直接指定后端地址（包含挂载前缀），优先于 --port。 */
  mcpUrl?: string;
  /** mcp 是否暴露 run_mutation / run_action 写工具。 */
  mcpWrites?: boolean;
  /** mcp 是否允许调用 internal 函数。 */
  mcpAllowInternal?: boolean;
  /** mcp 函数路径白名单（前缀 / 通配符）。 */
  mcpAllow?: string[];
  /** create / init 的模板；目前只有 chat。 */
  template?: ScaffoldTemplate;
  /**
   * create / init 是否安装依赖。
   *
   * 未显式指定时：非交互 create 默认 false，交互式会询问，init 默认 true。
   */
  install?: boolean;
  /** create / init 允许覆盖已存在的生成文件。 */
  force: boolean;
  /**
   * create / init 是否用 workspace:* / catalog: 引用依赖。
   *
   * 默认 true，适配尚未发版的仓库 workspace；`--no-workspace` 改为写入版本号。
   */
  workspace: boolean;
  /** create / init 选择的包管理器；省略时自动探测。 */
  packageManager?: PackageManager;
  /** 界面语言；优先于 VULTRO_LANG，默认英文。 */
  lang?: Locale;
}

/** 参数错误；入口会打印本地化消息并返回退出码 2。 */
export class UsageError extends Error {}

/** 返回所有选项的默认值。 */
export function defaultOptions(): CliOptions {
  return {
    command: "help",
    staticApi: false,
    staticDataModel: false,
    typecheck: "try",
    verbose: false,
    json: false,
    codegen: true,
    yes: false,
    persist: true,
    outDir: ".vultro/build",
    minify: true,
    sourcemap: true,
    force: false,
    workspace: true,
  };
}

/**
 * 解析 `process.argv.slice(2)`。
 *
 * 约定：
 * - 第一个位置参数是命令，第二个是项目目录（等价于 `--dir`）；
 * - 布尔选项支持 `--flag` 与 `--flag=true/false`；
 * - 带值选项支持 `--typecheck enable` 与 `--typecheck=enable`。
 */
export function parseArgs(argv: string[]): CliOptions {
  const options = defaultOptions();
  let hasCommand = false;

  // 先扫描 --lang，保证 `vultro --help --lang zh` 无论参数顺序都能输出中文帮助。
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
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
      case "--force":
        options.force = parseBoolean(name, inlineValue, true);
        break;
      case "--workspace":
        options.workspace = parseBoolean(name, inlineValue, true);
        break;
      case "--no-workspace":
        options.workspace = !parseBoolean(name, inlineValue, true);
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
        // 立即生效，让后续参数错误也使用选定语言。
        setLocale(locale);
        break;
      }
      case "--template": {
        const value = inlineValue ?? argv[++index];
        // 旧脚本传入 todo 时迁移到默认聊天室模板。
        if (value !== "chat" && value !== "todo") {
          throw new UsageError(
            localize(
              `--template must be chat (got "${value ?? ""}")`,
              `--template 只能是 chat（收到 "${value ?? ""}"）`,
            ),
          );
        }
        options.template = "chat";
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
      case "--bun":
        options.runtime = "bun";
        break;
      case "--node":
        options.runtime = "node";
        break;
      case "--cloudflare":
        options.runtime = "cloudflare";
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
        if (options.command === "dev" || options.command === "start") {
          options.devPort = parsed;
          break;
        }
        if (options.command !== "mcp") {
          throw new UsageError(
            localize(`Unknown option: ${name}`, `未知选项：${name}`),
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
      case "--codegen":
        options.codegen = parseBoolean(name, inlineValue, true);
        break;
      case "--yes":
      case "-y":
        options.yes = true;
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
        // 显式传 --no-typecheck=false 时保持默认 try，只有 true 才禁用。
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
        throw new UsageError(localize(`Unknown option: ${name}`, `未知选项：${name}`));
    }
  }

  return options;
}

/** 把字符串转换成命令枚举；只接受已经实现的命令。 */
function parseCommand(value: string): Command {
  if (
    value === "create" ||
    value === "init" ||
    value === "rules" ||
    value === "codegen" ||
    value === "dev" ||
    value === "build" ||
    value === "start" ||
    value === "mcp" ||
    value === "help" ||
    value === "version"
  ) {
    return value;
  }
  throw new UsageError(
    localize(
      `Unknown command: ${value} (available: create, init, rules, codegen, dev, build, start, mcp, help, version)`,
      `未知命令：${value}（可用命令：create、init、rules、codegen、dev、build、start、mcp、help、version）`,
    ),
  );
}

/** 拆分 `--flag=value`。 */
function splitOption(token: string): [string, string | undefined] {
  const equals = token.indexOf("=");
  if (equals === -1) return [token, undefined];
  return [token.slice(0, equals), token.slice(equals + 1)];
}

/** 解析布尔选项；显式取值方便脚本传 `--json=false`。 */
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
