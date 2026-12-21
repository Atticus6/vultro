/** 为 CLI 的独立 Convex 后端配置 Nitro，集中声明构建、注册表和运行时入口。 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createNitro } from "nitro/builder";
import type { NitroConfig } from "nitro/types";
import type { ScaffoldRuntime } from "./args.ts";
import { convexWasmPlugin } from "./convex-wasm.ts";
import { registerCloudflareBackend } from "./nitro-shared/cloudflare-config.ts";

/** 按平台配置 Nitro；独立后端使用 CLI 自己的配置文件名，以免与全栈项目重复挂载路由。 */
export function createBackendNitro(
  rootDir: string,
  runtime: ScaffoldRuntime,
  entryFile: string,
  config: NitroConfig,
  prefix = "",
) {
  const runtimeFile = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const cloudflare = runtime === "cloudflare";
  const preset = cloudflare
    ? "cloudflare-module"
    : config.dev
      ? "nitro-dev"
      : runtime === "bun"
        ? "bun"
        : "node-server";
  return createNitro(
    {
      rootDir,
      preset,
      builder: "rolldown",
      deps: {
        paths: {
          rolldown: import.meta.resolve("rolldown"),
          ...(cloudflare ? { miniflare: import.meta.resolve("miniflare") } : {}),
        },
      },
      buildDir: join(rootDir, ".vultro", config.dev ? "dev" : "build", ".nitro"),
      serverDir: false,
      noPublicDir: true,
      serverEntry: config.dev || cloudflare ? false : runtimeFile("./nitro-listen.ts"),
      features: { websocket: true },
      ...(cloudflare
        ? {
            modules: [{ setup: (nitro) => registerCloudflareBackend(nitro, prefix) }],
            alias: { "#vultro/convex-registry": entryFile },
          }
        : {
            plugins: [runtimeFile("./nitro-runtime.ts")],
            handlers: [{ route: "/**", handler: runtimeFile("./nitro-handler.ts") }],
            alias: {
              "#vultro-cli/registry": entryFile,
              "#vultro-cli/sqlite": runtimeFile(
                runtime === "bun" ? "./sqlite-bun.ts" : "./sqlite-node.ts",
              ),
            },
          }),
      ...config,
      // 不外置 Auth 的 WASM 胶水及其入口，否则 Node runner 会用原生 loader 解析 wbg。
      ...(runtime === "node"
        ? { noExternals: ["@convex-dev/auth", "password-hash-wasm"] }
        : {}),
      rolldownConfig: {
        ...config.rolldownConfig,
        // Node 的 native loader 会尝试链接 WASM imports；保留模块给 SDK 胶水代码实例化。
        ...(runtime === "node"
          ? { plugins: [convexWasmPlugin(), config.rolldownConfig?.plugins] }
          : {}),
        // 开发使用 nitro-dev preset，从 Node 构建时也要把 Bun 内置模块留给 worker。
        ...(runtime === "bun" ? { external: ["bun:sqlite"] } : {}),
      },
      virtual: { "#vultro-cli/settings": "export default {};", ...config.virtual },
    },
    {
      dotenv: false,
      c12: { configFile: "vultro.backend.config", rcFile: false, packageJson: false },
    },
  );
}
