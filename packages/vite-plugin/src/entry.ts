import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type { DocStoreBackend } from "@vultro/core/docstore";
import type { StorageBackend } from "@vultro/core/storage";
import { renderComponentRegistration } from "./components.ts";

/**
 * Vite 编译期注入的 Worker 入口。
 *
 * 为什么用虚拟模块而不是往 `convex/_generated/` 写文件：
 * - `_generated/` 必须和 Convex 官方保持一致（api / dataModel / server /
 *   components 等），多一个 `app.ts` / `worker.ts` 会让用户困惑，也会被
 *   codegen 的 “生成文件是否最新” 检查误判；
 * - 入口只是「schema + 所有函数模块 + components」的组合，完全可以在 Vite
 *   读取模块图时现场生成，dev / build 都走同一份逻辑，不需要落盘。
 *
 * 生成的入口用 Vite root 绝对路径（`/convex/...`）引用模块，因此虚拟模块
 * 本身不需要知道自己在磁盘上的位置。
 */

/** 虚拟入口的公开 id；`vultro.config.ts` 的 wrangler `main` 指向它。 */
export const VIRTUAL_ENTRY_ID = "virtual:vultro/entry";

/**
 * 必须交给 Worker（而不是静态资源）的路由。
 *
 * 这些是 Vultro 运行时自己的接口：Convex HTTP API、系统 UDF、文件上传下载、
 * HTTP actions、同步 WebSocket、usage / deployment / log stream 管理接口。
 * 由插件自动合并进 wrangler 的 `assets.run_worker_first`，应用不需要手写，
 * 也不会因为漏写某个前缀路径导致请求被 Assets 以 405 拦掉。
 */
const VULTRO_WORKER_ROUTES = [
  "/api/*",
  "/_dashboard",
  "/_dashboard/*",
  "/_storage/*",
  "/_http",
  "/_http/*",
  "/_sync/*",
  // Convex Auth / 自建 JWT 客户端通过它验证 access token。
  "/.well-known/*",
  "/list_usage_limits",
  "/get_current_usage",
  "/create_usage_limit",
  "/update_usage_limit/*",
  "/delete_usage_limit/*",
  "/pause_deployment",
  "/unpause_deployment",
  "/create_log_stream",
  "/update_log_stream/*",
  "/delete_log_stream/*",
  "/data/*",
  "/health",
] as const;

/** 按 API 前缀展开 Worker 路由（`/v1` → `/v1/api/*` ...）。 */
export function workerFirstRoutes(prefix: string): string[] {
  // 与核心配置的 `normalizeRoutePrefix` 保持同一规则：`v1`、`/v1/` 都先
  // 归一化成 `/v1`，否则 wrangler 的 run_worker_first 会得到
  // `v1/api/*`（缺前导斜杠，不匹配）这类无效模式。
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  const normalized = trimmed ? `/${trimmed}` : "";
  return VULTRO_WORKER_ROUTES.map((route) => `${normalized}${route}`);
}

/** Vite 内部使用的已解析 id；以 `\0` 开头避免被当成真实文件。 */
export const RESOLVED_VIRTUAL_ENTRY_ID = `\0${VIRTUAL_ENTRY_ID}`;

/** 生成入口时传给 `createRuntime` 的可序列化选项。 */
export interface EntryRuntimeOptions {
  prefix?: string;
  /** 与 `@vultro/core/config` 的 `VultroCloudflareDocstore` 保持一致。 */
  docstore?: "sqlite" | "d1" | "sharded" | "hyperdrive" | "postgres" | "mysql";
  d1ShardCount?: number;
  /** 配置层选择的文件存储后端；生成入口据此 import 对应包。 */
  storage?: StorageBackend;
  /** 配置层选择的文档存储后端；生成入口据此 import 对应包。 */
  docStore?: DocStoreBackend;
}

/**
 * 生成入口里初始化 `CONVEX_CLOUD_URL` 的代码行。
 *
 * Convex Auth 等组件在运行时直接读这个环境变量校验 token 的 issuer。
 * 放在生成的入口（而不是 Runtime 里）设置，避免一个进程里多个 Runtime
 * 互相覆盖彼此的 cloud URL。
 */
export function convexCloudUrlSetupLines(prefix?: string): string[] {
  // 归一化成 `/v1` 形态：容忍 `v1`、`v1/`、`/v1/` 等写法，避免拼出
  // `https://example.comv1` 这种缺斜杠的地址。
  const trimmed = (prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
  const normalized = trimmed ? `/${trimmed}` : "";
  return [
    "// Convex Auth 组件用 CONVEX_CLOUD_URL 校验 access token 的 issuer。",
    'const __vultroCloudBase = (process.env.VULTRO_DEPLOYMENT_URL ?? "http://localhost").replace(/\\/+$/, "");',
    `process.env.CONVEX_CLOUD_URL ??= __vultroCloudBase + ${JSON.stringify(normalized)};`,
    "",
  ];
}

/** 支持的源码扩展名，与 codegen 的扫描规则一致。 */
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

/**
 * 写入虚拟入口所需的项目信息。
 */
export interface VirtualEntryInput {
  /** 项目根目录，用于把文件路径转换成 Vite root 绝对路径。 */
  rootDir: string;
  /** `convex/` 目录（绝对路径）。 */
  convexDir: string;
  /** `defineConfig` 里 `entry` 传给 `createRuntime` 的选项。 */
  entryOptions?: EntryRuntimeOptions;
  /**
   * `cloudflare.frameworkEntry` 的绝对路径。
   *
   * 存在时生成组合默认导出：`prefix` 下的请求交给 Vultro 运行时，
   * 其余请求转发给这个入口的 default export（`{ fetch }`）。
   */
  frameworkEntry?: string;
}

/**
 * 扫描 `convex/` 下的模块文件。
 *
 * 过滤规则与 CLI 保持一致：跳过 `_generated`、`node_modules`、隐藏目录、
 * 声明文件、测试文件与 `convex.config.*`，只保留会被当作模块加载的源码。
 */
export function listConvexSourceFiles(convexDir: string): string[] {
  const files: string[] = [];

  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      // 目录不存在时返回空列表；真正的错误交给 codegen 报告。
      return;
    }

    for (const entry of entries) {
      if (entry.name === "_generated" || entry.name === "node_modules") continue;
      if (entry.name.startsWith(".")) continue;

      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      if (!SOURCE_EXTENSIONS.has(extname(entry.name))) continue;
      if (entry.name.endsWith(".d.ts")) continue;
      if (/\.(test|spec)\.[^.]+$/.test(entry.name)) continue;
      if (/^convex\.config\.[^.]+$/.test(entry.name)) continue;
      // auth.config 只描述身份提供方，不参与运行时模块映射。
      if (/^auth\.config\.[^.]+$/.test(entry.name)) continue;

      files.push(fullPath);
    }
  };

  walk(convexDir);
  return files.sort((left, right) => left.localeCompare(right));
}

/** 把绝对路径转换成 Vite root 绝对路径；统一使用 `/`。 */
function vitePath(rootDir: string, filePath: string): string {
  return `/${relative(rootDir, filePath).split(sep).join("/")}`;
}

/** 模块名：相对 `convex/`、不含扩展名，使用 `/`（与 Convex 的模块路径一致）。 */
function moduleName(convexDir: string, filePath: string): string {
  const relativePath = relative(convexDir, filePath).split(sep).join("/");
  const extension = extname(relativePath);
  return relativePath.slice(0, relativePath.length - extension.length);
}

/** 判断 schema 使用默认导出还是具名 `schema` 导出。 */
function schemaExportKind(filePath: string): "default" | "schema" {
  let source = "";
  try {
    source = readFileSync(filePath, "utf8");
  } catch {
    return "default";
  }
  if (/\bexport\s+default\b/.test(source)) return "default";
  if (/\bexport\s+(?:const|let|var)\s+schema\b/.test(source)) return "schema";
  return "default";
}

/**
 * 渲染虚拟入口源码。
 *
 * schema 可能是默认导出或具名 `schema` 导出（与 codegen 的兼容策略一致）。
 * 这里先读一眼源码判断导出形态，避免同时写两种导入产生构建告警。
 */
export function renderVirtualEntry(input: VirtualEntryInput): string {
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
    // 过滤掉 `convex/schema.ts` 之外的根级 helpers 仍保留；没有函数的模块
    // 进入 runtime 只会形成空模块，不参与 api，安全。
    .filter((module) => module.name.length > 0);

  const lines: string[] = [
    "/* eslint-disable */",
    "/**",
    " * 此模块由 @vultro/vite-plugin 在 Vite 编译期注入，不落盘。",
    " * 业务模块清单来自 convex/ 的静态扫描，_generated/ 保持 Convex 标准结构。",
    " */",
    "",
    'import { createRuntime } from "@vultro/runtime-cf";',
  ];

  if (schemaPath) {
    const kind = schemaExportKind(schemaPath);
    const specifier = JSON.stringify(vitePath(input.rootDir, schemaPath));
    lines.push(
      kind === "schema"
        ? `import { schema as __schema } from ${specifier};`
        : `import __schema from ${specifier};`,
    );
  }
  modules.forEach((module, index) => {
    lines.push(
      `import * as __module_${index} from ${JSON.stringify(
        vitePath(input.rootDir, module.filePath),
      )};`,
    );
  });

  lines.push("", ...renderComponentRegistration(input.rootDir, input.convexDir));
  lines.push("", ...convexCloudUrlSetupLines(input.entryOptions?.prefix));
  // frameworkEntry 组合模式：自定义入口与业务模块一起打进 Worker 产物，
  // 运行时按 prefix 拆分路由（见下方默认导出）。
  if (input.frameworkEntry) {
    lines.push(
      `import __vultroFramework from ${JSON.stringify(vitePath(input.rootDir, input.frameworkEntry))};`,
    );
  }
  if (schemaPath) {
    lines.push("const schema = __schema;");
  } else {
    lines.push("const schema = undefined;");
  }
  lines.push("");
  lines.push("export const modules = {");
  modules.forEach((module, index) => {
    lines.push(`  ${JSON.stringify(module.name)}: __module_${index},`);
  });
  lines.push("};");
  lines.push("");

  const runtimeOptions: string[] = [];
  if (input.entryOptions?.prefix) {
    runtimeOptions.push(`prefix: ${JSON.stringify(input.entryOptions.prefix)}`);
  }
  if (input.entryOptions?.docstore) {
    runtimeOptions.push(`docstore: ${JSON.stringify(input.entryOptions.docstore)}`);
  }
  if (input.entryOptions?.d1ShardCount !== undefined) {
    runtimeOptions.push(`d1ShardCount: ${input.entryOptions.d1ShardCount}`);
  }
  if (input.entryOptions?.storage) {
    const storage = input.entryOptions.storage;
    lines.push(
      `import { ${storage.exportName} as __vultroStorage } from ${JSON.stringify(
        storage.module,
      )};`,
    );
    runtimeOptions.push(
      `storage: __vultroStorage(${JSON.stringify(storage.options ?? {})})`,
    );
  }
  if (input.entryOptions?.docStore) {
    const docStore = input.entryOptions.docStore;
    // 先加载实现（注册 create），再 import 纯选择器；这样配置文件本身不会
    // 把 core 的运行时代码带进 Node 的 strip-only TS 加载器。
    lines.push(`import ${JSON.stringify(`${docStore.module}/runtime`)};`);
    lines.push(
      `import { ${docStore.exportName} as __vultroDocStore } from ${JSON.stringify(
        docStore.module,
      )};`,
    );
    runtimeOptions.push(
      `docStore: __vultroDocStore(${JSON.stringify(docStore.options ?? {})})`,
    );
  }
  const suffix = runtimeOptions.length > 0 ? `\n  ${runtimeOptions.join(",\n  ")},` : "";

  lines.push(`const runtime = createRuntime({
  schema,
  modules,
  components,${suffix}
});

export const VultroDO = runtime.VultroDO;
export const VultroSyncDO = runtime.VultroSyncDO;
`);

  /** Worker 的 HTTP / WebSocket / 静态资源入口。 */
  if (input.frameworkEntry) {
    // 组合默认导出：prefix 下的请求（Vultro API / 同步 / 系统接口）交给
    // 运行时 worker；其余请求交给自定义 framework 入口的 default export。
    // 配置解析层已经校验过 prefix 非空，这里再防御一次：`/` 归一化后是
    // 空串，若直接拼成 `//`，`/api/*` 等路径会全部漏给自定义入口。
    const normalizedPrefix = (input.entryOptions?.prefix ?? "")
      .trim()
      .replace(/^\/+|\/+$/g, "");
    if (!normalizedPrefix) {
      throw new Error(
        'cloudflare.frameworkEntry 的 prefix 不能为空或 "/"：它必须是非空前缀（例如 "/v1"），否则无法划分 Vultro 与自定义入口的路由边界。',
      );
    }
    const routePrefix = `/${normalizedPrefix}`;
    lines.push(`
// cloudflare.frameworkEntry 组合模式：
// - <prefix>/**  -> Vultro 运行时（API / 同步 / 系统接口）；
// - 其余请求     -> 自定义入口的 default export.fetch。
// 静态资源保持 assets-first：命中 Assets 的请求由 Cloudflare 直接返回，
// 只有未命中的请求才进入自定义入口；需要读静态资源时调用 env.ASSETS.fetch。
// （plugin 已按 prefix 注入 run_worker_first，Vultro API 优先进入 Worker。）
// 注意：虚拟入口在 Cloudflare dev runner 里按纯 JS 解析，这里不能写
// TypeScript 注解。
const __vultroRoutePrefix = ${JSON.stringify(routePrefix)};
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (
      __vultroRoutePrefix &&
      (pathname === __vultroRoutePrefix ||
        pathname.startsWith(__vultroRoutePrefix + "/"))
    ) {
      return runtime.worker.fetch(request, env, ctx);
    }
    const handler = __vultroFramework?.fetch;
    if (typeof handler !== "function") {
      return new Response(
        "cloudflare.frameworkEntry 的 default export 必须提供 fetch(request, env, ctx)",
        { status: 500 },
      );
    }
    return handler.call(__vultroFramework, request, env, ctx);
  },
};`);
  } else {
    lines.push(`
/** Worker 的 HTTP / WebSocket / 静态资源入口。 */
export default runtime.worker;`);
  }

  return lines.join("\n");
}
