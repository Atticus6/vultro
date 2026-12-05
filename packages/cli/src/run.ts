import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CliOptions } from "./args.ts";
import { localize } from "./i18n.ts";

/**
 * `vultro dev` / `vultro build` 的实现。
 *
 * 运行时差异（Cloudflare / Bun / Node）由 `vultro.config.ts` 和
 * `@vultro/vite-plugin` 决定，所以 CLI 只负责在应用根目录启动 Vite：
 *
 * - `dev`   → `vite`
 * - `build` → `vite build`
 *
 * 默认使用项目本地安装的 `node_modules/.bin/vite`，其次 `npx --no-install
 * vite`；只有显式设置 `VULTRO_BUN` 时才退回 `bun x vite`。这样 CLI 不需要
 * 依赖 Bun，也避免 `bun x` 临时下载不同版本的 Vite。
 */

/** 构造 Vite 参数；`viaBun` 时保留 `bun x vite` 的写法。 */
export function viteArgs(
  mode: "dev" | "build",
  passthrough: string[] = [],
  viaBun = false,
): string[] {
  const base = mode === "build" ? ["build"] : [];
  // `--bun` 强制 Vite 进程运行在 Bun 下；runtime: "bun" 的 dev 集成需要
  // Bun.SQL / 原生 WebSocket，而不是 Node 的兼容层。
  return viaBun
    ? ["--bun", "x", "vite", ...base, ...passthrough]
    : [...base, ...passthrough];
}

/**
 * 找到包含 Vite / Vultro 配置的应用根目录。
 *
 * 不能用 `findProjectDir`（它要求当前目录链上有 `convex/`）：拆分后的
 * play 应用把 `convex/` 放在共享包里，app 自己只有 `vite.config.ts` /
 * `vultro.config.ts`。这里从当前目录向上找这两个文件；找不到时退回
 * 起始目录，让 Vite 自己报错。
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

/** 跨平台的可执行文件名后缀。 */
function binaryName(name: string): string {
  return process.platform === "win32" ? `${name}.cmd` : name;
}

/** 从应用目录向上找本地安装的 Vite 可执行文件。 */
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

/** 解析出的 Vite 启动命令。 */
export interface ViteCommand {
  command: string;
  args: string[];
  label: string;
}

/** 选择 Vite 启动方式：本地 bin → npx → 显式 Bun。 */
export function viteCommand(
  rootDir: string,
  mode: "dev" | "build",
  passthrough: string[],
  runtime?: "cloudflare" | "bun" | "node" | "cloud",
): ViteCommand {
  // `--bun` 也直接选择 Bun 启动 Vite；否则 runtime: "bun" 的 dev 集成
  // 会因为 Vite 跑在 Node 下而无法访问 Bun.SQL。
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

/** 在应用根目录启动 Vite，并返回退出码。 */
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
        // 命令行覆盖优先于 vultro.config.ts；插件读取这个变量。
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
