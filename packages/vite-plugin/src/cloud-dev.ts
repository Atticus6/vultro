import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";
import { join, relative, sep } from "node:path";
import type { ViteDevServer } from "vite";
import { bundleCloudWorker } from "@vultro/runtime-cloud";
import {
  convexCloudUrlSetupLines,
  listConvexSourceFiles,
  type EntryRuntimeOptions,
} from "./entry.ts";
import { renderComponentRegistration } from "./components.ts";

/**
 * ============================================================================
 * Cloud（workerd）运行时的 Vite dev / build 集成
 * ============================================================================
 *
 * 定位上相当于一个极度精简的 `@cloudflare/vite-plugin` 替代：
 * - dev 模式：把 `convex/` 打成 `workerd` ESM + `.wasm`，拉起 `workerd serve`
 *   子进程（`VultroDO` / `VultroSyncDO` + `ClusterBucket`），并把 Vite dev server
 *   上匹配前缀的 HTTP 与 WebSocket 升级请求直接转发过去；
 * - build 模式：前端静态资源照常输出到 `dist/client`，Worker 服务端打包到
 *   `dist/server/index.js`（含 `.wasm` 与 sourcemap），直接作为 Cloudflare
 *   Worker 产物部署到 Cloudflare 账户，不再生成本地 `workerd.capnp`。
 */

/** Cloud 入口生成参数。 */
export interface CloudEntryInput {
  rootDir: string;
  convexDir: string;
  entryOptions?: EntryRuntimeOptions;
}

/** `vultro.config.ts` 解析出的 Cloud 配置最小子集。 */
export interface CloudRuntimeConfig {
  port: number;
  hostname: string;
  dataDir: string;
  workerdBin?: string;
  r2: boolean;
  compatibilityDate: string;
  env: Record<string, string>;
}

/** 生成 `node_modules/.vultro/cloud-entry.ts` 的内容。 */
export function renderCloudEntry(input: CloudEntryInput): string {
  const files = listConvexSourceFiles(input.convexDir);
  const schemaPath = files.find((file) =>
    /(^|\/)schema\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file),
  );
  const modules = files
    .filter((file) => file !== schemaPath)
    .map((file) => ({
      name: moduleName(input.convexDir, file),
      filePath: file,
    }))
    .filter((mod) => mod.name.length > 0);

  const lines: string[] = [
    "/* eslint-disable */",
    "/**",
    " * 此文件由 @vultro/vite-plugin 为 Cloud（workerd）运行时生成，不参与提交。",
    " */",
    "",
    'import { createRuntime } from "@vultro/runtime-cloud/worker";',
  ];

  if (schemaPath) {
    const specifier = JSON.stringify(schemaPath);
    const source = readSchemaSource(schemaPath);
    lines.push(
      /\bexport\s+default\b/.test(source)
        ? `import schema from ${specifier};`
        : `import { schema } from ${specifier};`,
    );
  } else {
    lines.push("const schema = undefined;");
  }

  modules.forEach((mod, index) => {
    lines.push(`import * as __module_${index} from ${JSON.stringify(mod.filePath)};`);
  });

  lines.push("", ...renderComponentRegistration(input.rootDir, input.convexDir, true));
  lines.push("", ...convexCloudUrlSetupLines(input.entryOptions?.prefix));
  lines.push("const modules = {");
  modules.forEach((mod, index) => {
    lines.push(`  ${JSON.stringify(mod.name)}: __module_${index},`);
  });
  lines.push("};");
  lines.push("");

  const runtimeOptions: string[] = ["  schema,", "  modules,", "  components,"];
  if (input.entryOptions?.prefix) {
    runtimeOptions.push(`  prefix: ${JSON.stringify(input.entryOptions.prefix)},`);
  }

  lines.push(
    "const runtime = createRuntime({",
    ...runtimeOptions,
    "});",
    "",
    "export const VultroDO = runtime.VultroDO;",
    "export const VultroSyncDO = runtime.VultroSyncDO;",
    "export default runtime.worker;",
    "",
  );

  return lines.join("\n");
}

/** 写入 `node_modules/.vultro/cloud-entry.ts` 并返回文件路径。 */
export function writeCloudEntry(input: CloudEntryInput): string {
  const directory = join(input.rootDir, "node_modules", ".vultro");
  mkdirSync(directory, { recursive: true });
  const entryPath = join(directory, "cloud-entry.ts");
  writeFileSync(entryPath, renderCloudEntry(input), "utf8");
  return entryPath;
}

export interface CloudDevProxyOptions {
  getTargetPort: () => number | undefined;
  getError: () => string | undefined;
  shouldHandle: (pathname: string) => boolean;
  /** 是否开启了 `VULTRO_TRUST_LOCALHOST`；开启时必须拒绝带转发头或非本机来源的无 token 请求。 */
  isTrustLocalhost?: () => boolean;
  /**
   * 部署配置的 admin token（`cloud.env.VULTRO_ADMIN_TOKEN`）。
   *
   * 配置后，非本机请求的 `Authorization: Convex <token>` 必须**精确匹配**
   * 才能通过 localhost-trust 兜底——只做语法检查会让伪造 token 的请求
   * 绕过守卫直接拿到管理员权限。未配置时（纯本地开发）保持原行为：
   * 允许带任意 Convex 语法的请求通过，供本机代理 / 隧道场景使用。
   */
  getAdminToken?: () => string | undefined;
}

/**
 * 与 `runtime-dev.ts` 一致：带转发头或非回环地址一律视为非本机来源，
 * 不能依赖可被客户端伪造的 `Host` 头授予本机管理员信任。
 */
export function isLocalCloudRequest(request: IncomingMessage): boolean {
  if (
    request.headers["x-forwarded-for"] ||
    request.headers["x-real-ip"] ||
    request.headers.forwarded
  ) {
    return false;
  }
  const address = request.socket.remoteAddress ?? "";
  if (!address) return true;
  const normalized = address.replace(/^::ffff:/, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function hasConvexAdminAuth(request: IncomingMessage): boolean {
  const auth = request.headers.authorization;
  return typeof auth === "string" && /^Convex\s+\S+/i.test(auth.trim());
}

/**
 * 判断非本机请求是否携带了**无效**的 admin 凭据。
 *
 * 仅当部署配置了 `VULTRO_ADMIN_TOKEN` 时才参与判定：此时凭据必须精确
 * 匹配，错误 token 要在进入 localhost-trust 兜底**之前**就被拒绝；
 * 未配置 token 时返回 false（不参与判定，维持纯本地开发的兜底语义）。
 * 导出是为了单测覆盖。
 */
export function hasInvalidConvexAdminAuth(
  request: IncomingMessage,
  adminToken: string | undefined,
): boolean {
  if (!adminToken) return false;
  const auth = request.headers.authorization?.trim();
  if (typeof auth !== "string") return false;
  const match = /^Convex\s+(.+)$/i.exec(auth);
  return match?.[1]?.trim() !== adminToken;
}

/**
 * 在 Vite dev server 上挂载极简 HTTP + WebSocket 代理，把 Vultro API 与
 * `/sync` 升级请求直接转发到本地 `workerd` 实例。
 */
export function installCloudDevProxy(
  devServer: ViteDevServer,
  options: CloudDevProxyOptions,
): () => void {
  devServer.middlewares.use((request, response, next) => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    if (!options.shouldHandle(pathname)) {
      next();
      return;
    }

    if (options.isTrustLocalhost?.()) {
      // 配置了 admin token 时先拒绝错误凭据，再考虑 localhost-trust 兜底；
      // 顺序不能反，否则伪造 token 会绕过守卫拿到管理员权限。
      if (hasInvalidConvexAdminAuth(request, options.getAdminToken?.())) {
        response.statusCode = 403;
        response.setHeader("content-type", "text/plain; charset=utf-8");
        response.end("Forbidden: invalid admin credentials");
        return;
      }
      if (!isLocalCloudRequest(request) && !hasConvexAdminAuth(request)) {
        response.statusCode = 403;
        response.setHeader("content-type", "text/plain; charset=utf-8");
        response.end(
          "Forbidden: non-local request rejected under VULTRO_TRUST_LOCALHOST",
        );
        return;
      }
    }

    const port = options.getTargetPort();
    if (!port) {
      response.statusCode = 503;
      response.setHeader("content-type", "text/plain; charset=utf-8");
      response.end(options.getError() ?? "Vultro Cloud (workerd) runtime is not ready");
      return;
    }

    const upstream = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: request.method,
        path: request.url ?? "/",
        headers: request.headers,
      },
      (upstreamRes) => {
        response.statusCode = upstreamRes.statusCode ?? 502;
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (value !== undefined) response.setHeader(key, value);
        }
        upstreamRes.pipe(response);
      },
    );

    upstream.on("error", (error) => {
      if (!response.headersSent) {
        response.statusCode = 502;
        response.setHeader("content-type", "text/plain; charset=utf-8");
      }
      response.end(`Vultro Cloud proxy error: ${error.message}`);
    });

    request.pipe(upstream);
  });

  // WebSocket 升级走原始 TCP 隧道，直接转发握手与后续帧，无需二次编解码。
  const onUpgrade = (
    request: IncomingMessage,
    clientSocket: Socket,
    head: Buffer,
  ): void => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    if (!options.shouldHandle(pathname)) return;

    if (options.isTrustLocalhost?.()) {
      // 与 HTTP 路径一致：先拒绝错误凭据，再做 localhost-trust 兜底判断。
      if (hasInvalidConvexAdminAuth(request, options.getAdminToken?.())) {
        clientSocket.destroy();
        return;
      }
      if (!isLocalCloudRequest(request) && !hasConvexAdminAuth(request)) {
        clientSocket.destroy();
        return;
      }
    }

    const port = options.getTargetPort();
    if (!port) {
      clientSocket.destroy();
      return;
    }

    const upstreamSocket = connect(port, "127.0.0.1", () => {
      const headerLines: string[] = [
        `${request.method ?? "GET"} ${request.url ?? "/"} HTTP/${request.httpVersion || "1.1"}`,
      ];
      for (let i = 0; i < request.rawHeaders.length; i += 2) {
        const name = request.rawHeaders[i];
        const value = request.rawHeaders[i + 1];
        if (name && value !== undefined) {
          headerLines.push(`${name}: ${value}`);
        }
      }
      upstreamSocket.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });

    const closeBoth = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };
    upstreamSocket.on("error", closeBoth);
    clientSocket.on("error", closeBoth);
  };

  devServer.httpServer?.on("upgrade", onUpgrade);
  return () => {
    devServer.httpServer?.off("upgrade", onUpgrade);
  };
}

/** 生产构建输出参数。 */
export interface BuildCloudBundleOptions {
  rootDir: string;
  entryFile: string;
  logLevel?: "info" | "warn" | "error" | "silent";
}

/**
 * 生产构建：只产出标准 Cloudflare Worker 产物 `dist/server/index.js`
 * （以及随附的 `.wasm` 与 `.map`），不生成 `workerd.capnp` 或本地启动脚本，
 * 与 `bun` / `node` 运行时的 `dist/server` 目录结构保持一致。
 */
export async function buildCloudProduction(
  options: BuildCloudBundleOptions,
): Promise<void> {
  const outDir = join(options.rootDir, "dist", "server");
  await bundleCloudWorker({
    rootDir: options.rootDir,
    outDir,
    capnpDir: outDir,
    entryFile: options.entryFile,
    entryFileName: "index.js",
    sourcemap: true,
    minify: false,
    logLevel: options.logLevel ?? "info",
  });
}

function readSchemaSource(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function moduleName(convexDir: string, filePath: string): string {
  const relativePath = relative(convexDir, filePath).split(sep).join("/");
  const extension = relativePath.includes(".") ? `.${relativePath.split(".").pop()}` : "";
  return relativePath.slice(0, relativePath.length - extension.length);
}
