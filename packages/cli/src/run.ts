import { spawn } from "node:child_process";
import type { CliOptions } from "./args.ts";
import { findProjectDir } from "./project.ts";

/**
 * `vultro dev` / `vultro build` 的实现。
 *
 * 运行时差异（Cloudflare / Bun / Node）由 `vultro.config.ts` 和
 * `@vultro/vite-plugin` 决定，所以 CLI 只负责在项目根目录启动 Vite：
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

/** 在项目根目录启动 Vite，并返回退出码。 */
export function runVite(mode: "dev" | "build", options: CliOptions): Promise<number> {
  const rootDir = findProjectDir(options.dir);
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
