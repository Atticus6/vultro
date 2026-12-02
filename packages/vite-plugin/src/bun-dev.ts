import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { listConvexSourceFiles, type EntryRuntimeOptions } from "./entry.ts";

/**
 * Bun 运行时的开发服务器支持。
 *
 * Vite dev server 跑在 Node 上，而 `runtime: "bun"` 需要真正的 Bun 进程
 * （`Bun.serve` / `Bun.SQL`）。这里生成一个只提供 HTTP + WebSocket API 的
 * Bun 入口，用子进程启动，再由 Vite 的 proxy 把 `/v1/*` 转发过去。页面本身
 * 仍由 Vite 提供，React HMR 不受影响。
 */

/** 生成 Bun 入口需要的项目信息。 */
export interface BunEntryInput {
  rootDir: string;
  convexDir: string;
  entryOptions?: EntryRuntimeOptions;
  /** 解析后的 Bun 配置（dataDir / hostname / port）。 */
  bun: { port: number; hostname: string; dataDir: string };
  /**
   * `dev`：监听 Unix socket，由 Vite 在同一个端口转发；
   * `build`：监听 TCP 端口，作为独立服务器运行。
   */
  mode: "dev" | "build";
  /** dev 模式的 Unix socket 路径。 */
  socketPath?: string;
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
    " * dev：API 监听 Unix socket，由 Vite 同端口转发；build：独立服务器。",
    " */",
    "",
    'import { createBunHandler, createBunRuntime } from "@vultro/bun";',
    `import { components } from ${JSON.stringify(
      join(input.convexDir, "_generated", "components.ts"),
    )};`,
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

  modules.forEach((module, index) => {
    lines.push(`import * as __module_${index} from ${JSON.stringify(module.filePath)};`);
  });

  lines.push("");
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
  lines.push("});");
  lines.push("");
  if (input.mode === "dev") {
    lines.push('const handler = createBunHandler(runtime, { transport: "unix" });');
    lines.push("Bun.serve({");
    lines.push(`  unix: ${JSON.stringify(input.socketPath)},`);
    lines.push("  fetch: handler.fetch,");
    lines.push("  websocket: handler.websocket,");
    lines.push("});");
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

/** 启动 Bun 子进程；stdout / stderr 交给调用方转发到 Vite logger。 */
export function startBunBackend(options: {
  bunBinary: string;
  entryPath: string;
  cwd: string;
  onLog: (line: string) => void;
  onError: (error: unknown) => void;
}): ChildProcess {
  const child = spawn(options.bunBinary, ["--watch", options.entryPath], {
    cwd: options.cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "1" },
  });

  const forward = (chunk: Buffer | string) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.trim()) options.onLog(line);
    }
  };
  child.stdout?.on("data", forward);
  child.stderr?.on("data", forward);
  child.on("error", options.onError);
  return child;
}

/** 删除上一次运行残留的 Unix socket 文件（Bun 不接受已存在的路径）。 */
export function removeStaleSocket(socketPath: string): void {
  try {
    unlinkSync(socketPath);
  } catch {
    // 不存在时忽略。
  }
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
