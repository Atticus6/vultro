/** Nitro 模块和独立 CLI 共用的 Worker 路由与存储绑定。 */
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Nitro } from "nitro/types";

/** Cloudflare Worker 预设下自动生成的 Wrangler 绑定配置。 */
export interface CloudflareRuntimeOptions {
  /** R2 binding 名称，默认 `VULTRO_R2`。 */
  r2Binding?: string;
  /** 自动写入 Wrangler 配置的 R2 bucket 名，默认 `<worker-name>-files`。 */
  r2Bucket?: string;
}

/** 从 package.json / 目录名生成合法的 R2 bucket 默认名。 */
function defaultBucketName(nitro: Nitro, wrangler: Record<string, unknown>): string {
  let source = typeof wrangler.name === "string" ? wrangler.name : "";
  if (!source) {
    try {
      const pkg = JSON.parse(
        readFileSync(join(nitro.options.rootDir, "package.json"), "utf8"),
      ) as { name?: unknown };
      if (typeof pkg.name === "string") source = pkg.name.split("/").pop() ?? "";
    } catch {
      // 没有 package.json 时回退到项目目录名。
    }
  }
  if (!source) source = basename(nitro.options.rootDir);
  const safe = source
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${safe || "vultro"}-files`;
}

/**
 * 为 Cloudflare Worker 预设补齐运行时所需的绑定：
 * - Nitro 内置 `$DurableObject` 类（SQLite 存储）及对应 migration；
 * - 供文件存储使用的 R2 bucket binding（默认 VULTRO_R2）。
 */
function configureCloudflareBindings(
  nitro: Nitro,
  options: CloudflareRuntimeOptions = {},
): void {
  const cf = (nitro.options.cloudflare ??= {});
  const wrangler = (cf.wrangler ??= {}) as Record<string, any>;

  const durableObjects = (wrangler.durable_objects ??= {}) as {
    bindings?: Array<Record<string, unknown>>;
  };
  const bindings = (durableObjects.bindings ??= []);
  if (!bindings.some((binding) => binding.class_name === "$DurableObject")) {
    // 绑定名与类名都用 Nitro 约定的 $DurableObject；crossws 也靠它做 WS 转发。
    bindings.push({ name: "$DurableObject", class_name: "$DurableObject" });
  }

  const migrations = (wrangler.migrations ??= []) as Array<{
    tag?: string;
    new_sqlite_classes?: string[];
  }>;
  if (
    !migrations.some((migration) =>
      migration.new_sqlite_classes?.includes("$DurableObject"),
    )
  ) {
    migrations.push({
      tag: "vultro-do-sqlite-v1",
      new_sqlite_classes: ["$DurableObject"],
    });
  }

  const r2Binding = options.r2Binding ?? "VULTRO_R2";
  const r2Buckets = (wrangler.r2_buckets ??= []) as Array<{
    binding?: string;
    bucket_name?: string;
  }>;
  if (!r2Buckets.some((bucket) => bucket.binding === r2Binding)) {
    r2Buckets.push({
      binding: r2Binding,
      bucket_name: options.r2Bucket ?? defaultBucketName(nitro, wrangler),
    });
  }
}

/** 挂载 Worker/DO 的 Convex 路由。调用方提供注册表虚拟模块。 */
export function registerCloudflareBackend(
  nitro: Nitro,
  prefix: string,
  bindings?: CloudflareRuntimeOptions,
): void {
  configureCloudflareBindings(nitro, bindings);
  const file = (name: string) =>
    fileURLToPath(new URL(`./cloudflare/${name}.ts`, import.meta.url));
  const { options } = nitro;
  options.features.websocket = true;
  options.plugins.unshift(file("plugin"));
  options.handlers.push({
    route: prefix + "/api/:version/sync",
    handler: file("sync"),
    ws: true,
  });
  const http = file("http");
  for (const route of [
    "/api/**",
    "/_http/**",
    "/_storage/**",
    "/health",
    "/.well-known/jwks.json",
  ]) {
    options.handlers.push({ route: prefix + route, handler: http });
  }
}
