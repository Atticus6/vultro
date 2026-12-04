import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  convexCloudUrlSetupLines,
  listConvexSourceFiles,
  type EntryRuntimeOptions,
} from "./entry.ts";
import { renderComponentRegistration } from "./components.ts";

/**
 * Bun 运行时的开发服务器支持。
 *
 * dev 模式要求 Vite 本身运行在 Bun 下（`VULTRO_BUN=bun vultro dev`），
 * 这样 `Bun.SQL` 可用。生成的入口只导出 runtime，由 Vite middleware 直接
 * 调用；页面和 HMR 仍由 Vite 提供。build 模式仍然生成独立的 Bun 服务器。
 */

/** 生成 Bun 入口需要的项目信息。 */
export interface BunEntryInput {
  rootDir: string;
  convexDir: string;
  entryOptions?: EntryRuntimeOptions;
  /** 解析后的 Bun 配置（dataDir / hostname / port）。 */
  bun: { port: number; hostname: string; dataDir: string };
  /**
   * `dev`：只导出 runtime，由 Vite middleware 直接调用；
   * `build`：监听 TCP 端口，作为独立服务器运行。
   */
  mode: "dev" | "build";
}

/** 生成 `node_modules/.vultro/bun-entry.ts` 的内容。 */
export function renderBunEntry(input: BunEntryInput): string {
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
    .filter((module) => module.name.length > 0);

  const lines: string[] = [
    "/* eslint-disable */",
    "/**",
    " * 此文件由 @vultro/vite-plugin 为 Bun 运行时生成，不参与提交。",
    " * dev：导出 runtime，由 Vite middleware 直接调用；build：独立服务器。",
    " */",
    "",
    input.mode === "dev"
      ? 'import { createBunRuntime } from "@vultro/runtime-bun";'
      : 'import { createBunHandler, createBunRuntime } from "@vultro/runtime-bun";',
  ];

  if (input.entryOptions?.storage) {
    const storage = input.entryOptions.storage;
    lines.push(
      `import { ${storage.exportName} as __vultroStorage } from ${JSON.stringify(
        storage.module,
      )};`,
    );
  }
  if (input.entryOptions?.docStore) {
    const docStore = input.entryOptions.docStore;
    lines.push(`import ${JSON.stringify(`${docStore.module}/runtime`)};`);
    lines.push(
      `import { ${docStore.exportName} as __vultroDocStore } from ${JSON.stringify(
        docStore.module,
      )};`,
    );
  }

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

  modules.forEach((module, index) => {
    lines.push(`import * as __module_${index} from ${JSON.stringify(module.filePath)};`);
  });

  lines.push("", ...renderComponentRegistration(input.rootDir, input.convexDir));
  lines.push("", ...convexCloudUrlSetupLines(input.entryOptions?.prefix));
  lines.push("const modules = {");
  modules.forEach((module, index) => {
    lines.push(`  ${JSON.stringify(module.name)}: __module_${index},`);
  });
  lines.push("};");
  lines.push("");
  lines.push("const runtime = await createBunRuntime({");
  lines.push("  schema,");
  lines.push("  modules,");
  lines.push("  components,");
  if (input.entryOptions?.prefix) {
    lines.push(`  prefix: ${JSON.stringify(input.entryOptions.prefix)},`);
  }
  if (input.mode === "dev") {
    lines.push(`  dataDir: ${JSON.stringify(input.bun.dataDir)},`);
  } else {
    // 构建产物不能把构建机路径烘焙进去；部署时用 VULTRO_DATA_DIR 覆盖。
    lines.push(`  dataDir: process.env.VULTRO_DATA_DIR ?? "./.vultro",`);
  }
  if (input.entryOptions?.storage) {
    lines.push(
      `  storage: __vultroStorage(${JSON.stringify(
        input.entryOptions.storage.options ?? {},
      )}),`,
    );
  }
  if (input.entryOptions?.docStore) {
    lines.push(
      `  docStore: __vultroDocStore(${JSON.stringify(
        input.entryOptions.docStore.options ?? {},
      )}),`,
    );
  }
  lines.push("});");
  lines.push("");
  if (input.mode === "dev") {
    // dev 模式不再自己监听端口 / Unix socket；Vite 通过 ssrLoadModule
    // 加载这个模块，并直接把请求交给 `runtime.handle`。
    lines.push("export { runtime };");
  } else {
    // 生产服务器：API + dist/client 静态资源都在同一个 Bun 进程里。
    lines.push('const handler = createBunHandler(runtime, { transport: "tcp" });');
    lines.push('const clientRoot = new URL("../client/", import.meta.url);');
    lines.push("Bun.serve({");
    lines.push(`  port: Number(process.env.PORT ?? ${input.bun.port}),`);
    lines.push(`  hostname: process.env.HOST ?? ${JSON.stringify(input.bun.hostname)},`);
    lines.push("  websocket: handler.websocket,");
    lines.push("  async fetch(request, server) {");
    lines.push("    const response = await handler.fetch(request, server);");
    lines.push(
      "    if (response === undefined || response.status !== 404) return response;",
    );
    lines.push("    const pathname = new URL(request.url).pathname;");
    lines.push(
      '    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\\/+/, "");',
    );
    lines.push('    if (relative.includes("..")) {');
    lines.push('      return new Response("Not found", { status: 404 });');
    lines.push("    }");
    lines.push("    const file = Bun.file(new URL(relative, clientRoot));");
    lines.push("    if (await file.exists()) return new Response(file);");
    lines.push('    return new Response(Bun.file(new URL("index.html", clientRoot)));');
    lines.push("  },");
    lines.push("});");
  }
  lines.push("");

  return lines.join("\n");
}

/** 生成的临时文件目录：`node_modules/.vultro`（与 Vite 的 `.vite` 一致）。 */
export function generatedDir(rootDir: string): string {
  return join(rootDir, "node_modules", ".vultro");
}

/** 写入并返回生成的入口路径。 */
export function writeBunEntry(input: BunEntryInput): string {
  const directory = generatedDir(input.rootDir);
  const entryPath = join(directory, "bun-entry.ts");
  mkdirSync(directory, { recursive: true });
  writeFileSync(entryPath, renderBunEntry(input), "utf8");
  return entryPath;
}

/** 读取 schema 源码，用于判断默认导出还是具名导出。 */
function readSchemaSource(filePath: string): string {
  try {
    // 这里只读一次小文件，用于选择 import 形式。
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

/** 模块名：相对 `convex/`、不含扩展名。 */
function moduleName(convexDir: string, filePath: string): string {
  const relativePath = relative(convexDir, filePath).split(sep).join("/");
  const extension = relativePath.includes(".") ? `.${relativePath.split(".").pop()}` : "";
  return relativePath.slice(0, relativePath.length - extension.length);
}
