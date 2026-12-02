import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 调用 `@vultro/cli` 的 codegen。
 *
 * 有两种执行策略，原因在于运行时的模块缓存语义：
 *
 * - **Bun**：直接 `import("@vultro/cli/codegen")` 调 `generate()` API。
 *   Bun 会把 ESM `import()` 的结果登记到 `require.cache`，CLI 在加载前
 *   删除项目源码的缓存条目，下一次 `import()` 就会重新读取磁盘。进程内
 *   调用没有启动开销，是最优路径。
 * - **Node**：回退到独立的 `bun <cli> codegen` 子进程。Node 的 ESM 缓存
 *   不暴露、也没有失效 API，常驻进程里第二次 `import()` 一定拿到旧模块
 *   （文件改了、查询参数变了也一样）；只有换一个进程才能得到干净的模块图。
 *   Vite 的配置加载器 / `cf dev` / `cf build` 都跑在 Node 下，所以这条
 *   路径是真实需要的，不是「懒得调 API」。
 *
 * 两种路径都会把 `--json` 的结果归一化成 `CodegenRunResult`，调用方不需要
 * 关心当前是哪种策略。
 */

/** 生成文件的状态，与 CLI `--json` 输出保持一致。 */
export interface CodegenFileStatus {
  fileName: string;
  status: "created" | "updated" | "unchanged";
}

/** 一次 codegen 的结构化结果。 */
export interface CodegenRunResult {
  files: CodegenFileStatus[];
  /** 内容真正发生变化的文件（不含 `unchanged`）。 */
  changed: CodegenFileStatus[];
  /** 耗时，便于在 debug 日志里观察。 */
  durationMs: number;
  /** 本次实际使用的执行策略，便于测试和排障。 */
  strategy: "api" | "process";
}

/** 单次生成需要的参数。 */
export interface CodegenRunOptions {
  /** 项目根目录（包含 `convex/` 的目录，绝对路径）。 */
  rootDir: string;
  /** 是否生成显式 API 模块树，透传 `--static-api`。 */
  staticApi?: boolean;
  /** 是否生成静态 DataModel，透传 `--static-data-model`。 */
  staticDataModel?: boolean;
  /** 是否在生成后跑 TypeScript 检查；默认关闭，避免每次保存都做全量检查。 */
  typecheck?: boolean;
  /**
   * 执行策略：
   * - `auto`（默认）：Bun 下走 API，Node 下走子进程；
   * - `api`：强制进程内 API（仅 Bun 等支持模块缓存失效的运行时正确）；
   * - `process`：强制子进程（测试 / 排障用）。
   */
  strategy?: "auto" | "api" | "process";
  /** `bun` 可执行文件；默认 "bun"，可用环境变量或选项覆盖。 */
  bunBinary?: string;
  /** CLI 入口；默认从 `@vultro/cli` 的 package.json 解析。 */
  cliEntry?: string;
}

/** 当前进程是否是 Bun。Bun 的 `require.cache` 可以清掉 ESM 模块。 */
export function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
}

/**
 * 解析 CLI 入口文件。
 *
 * 优先通过 `@vultro/cli/package.json` 的 `bin.vultro` 定位，这样包被
 * 正常安装（或被 workspace 链接）时都成立；解析失败时回退到 monorepo
 * 内的相对路径，保证 `bun install` 之前也能跑起来。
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

/** 按策略执行一次 codegen。 */
export async function runCodegen(options: CodegenRunOptions): Promise<CodegenRunResult> {
  const strategy = options.strategy ?? "auto";
  const useApi = strategy === "api" || (strategy === "auto" && isBunRuntime());
  return useApi ? runCodegenInProcess(options) : runCodegenSubprocess(options);
}

/**
 * 进程内调用 CLI 的 `generate()` API。
 *
 * 动态 `import()` 保证只有真正走到这条路径时才会加载 CLI 源码：
 * Node 下如果静态导入，配置打包器可能把 CLI（以及它引用的 TS 模块）
 * 带进 Vite 的配置 bundle，增加不必要的不确定性。
 *
 * `refreshModules: true` 让 CLI 在导入用户模块前先清掉项目源码的模块
 * 缓存，否则常驻进程会一直读到旧版本。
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
      // 监听模式必须关掉类型检查：`bun check` 是秒级全量检查，
      // 每次保存都跑会让编辑体验塌陷。需要类型检查请用 `vultro check`。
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

/** 子进程执行：Node 下唯一能保证模块图干净的方式。 */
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
      // Vite 进程的标准输入没有意义；stdout / stderr 需要收集起来解析 JSON。
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        // 禁用 ANSI，避免 `--json` 里混入颜色转义导致解析失败。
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

    // `error` 只在进程根本没起来时触发（例如找不到 bun）；`close` 一定会来。
    child.on("error", (error) => {
      reject(new Error(`无法启动 ${bunBinary} 执行 vultro codegen：${error.message}`));
    });

    child.on("close", (code) => {
      const durationMs = Math.round(performance.now() - startedAt);
      const parsed = parseJsonOutput(stdout);

      if (code !== 0) {
        const message =
          parsed?.error ??
          (stderr.trim() || stdout.trim() || `vultro codegen 退出码 ${code}`);
        reject(new Error(message));
        return;
      }

      if (!parsed || !Array.isArray(parsed.files)) {
        reject(
          new Error(
            `vultro codegen 的 --json 输出无法解析：${stdout.trim() || stderr.trim()}`,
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

/** 从 CLI 的标准输出里取出 JSON；兼容用户代码意外打印的日志行。 */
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
