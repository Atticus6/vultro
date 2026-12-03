import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CliOptions } from "./args.ts";

/**
 * `vultro dev` / `vultro build` 的实现。
 *
 * 运行时差异（Cloudflare / Bun / Node）由 `vultro.config.ts` 和
 * `@vultro/vite-plugin` 决定，所以 CLI 只负责在应用根目录启动 Vite：
 *
 * - `dev`   → `vite`
 * - `build` → `vite build`
 *
 * 额外参数原样透传（例如 `vultro dev --port 8787`）。Vite 通过 Bun 的
 * `bun x` 启动，与仓库其它脚本的解析规则一致。
 */

/** 构造 `bun` 的完整参数；抽出来便于测试。 */
export function viteArgs(mode: "dev" | "build", passthrough: string[] = []): string[] {
  return ["x", "vite", ...(mode === "build" ? ["build"] : []), ...passthrough];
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

/** 在应用根目录启动 Vite，并返回退出码。 */
export function runVite(mode: "dev" | "build", options: CliOptions): Promise<number> {
  const rootDir = findAppDir(options.dir);
  const bun = process.env.VULTRO_BUN ?? "bun";

  return new Promise<number>((resolve, reject) => {
    const child = spawn(bun, viteArgs(mode, options.passthrough), {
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
          `无法启动 Vite（${bun} x vite）：${error.message}。请确认已安装 Bun 与 vite。`,
        ),
      );
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}
