import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { listConvexSourceFiles, type EntryRuntimeOptions } from "./entry.ts";

/**
 * Node 运行时的 dev / build 入口生成。
 *
 * 与 Bun 的差别只在运行时包：Node 用 `@vultro/node`（`node:sqlite` +
 * `node:http` + `ws`），dev 仍然把 API 放到 Unix socket，由 Vite 同端口转发。
 * 由于 Node 不能直接 import 项目里的 TS（参数属性等语法不在 strip-only
 * 范围），dev 入口通过 `jiti` 加载。
 */

/** 生成 Node 入口需要的项目信息。 */
export interface NodeEntryInput {
  rootDir: string;
  convexDir: string;
  entryOptions?: EntryRuntimeOptions;
  node: { port: number; hostname: string; dataDir: string };
  mode: "dev" | "build";
  socketPath?: string;
}

/** 生成 `node_modules/.vultro/node-entry.ts` 的内容。 */
export function renderNodeEntry(input: NodeEntryInput): string {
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
    " * 此文件由 @vultro/vite-plugin 为 Node 运行时生成，不参与提交。",
    " * dev：Unix socket；build：独立 TCP 服务器 + dist/client 静态托管。",
    " */",
    "",
    'import { fileURLToPath } from "node:url";',
    'import { createNodeRuntime, createNodeServer } from "@vultro/node";',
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
  lines.push("const runtime = await createNodeRuntime({");
  lines.push("  schema,");
  lines.push("  modules,");
  lines.push("  components,");
  if (input.entryOptions?.prefix) {
    lines.push(`  prefix: ${JSON.stringify(input.entryOptions.prefix)},`);
  }
  if (input.mode === "dev") {
    lines.push(`  dataDir: ${JSON.stringify(input.node.dataDir)},`);
  } else {
    lines.push(`  dataDir: process.env.VULTRO_DATA_DIR ?? "./.vultro",`);
  }
  lines.push("});");
  lines.push("");

  if (input.mode === "dev") {
    lines.push("await createNodeServer(runtime, {");
    lines.push(`  unix: ${JSON.stringify(input.socketPath)},`);
    lines.push("});");
  } else {
    lines.push('const staticDir = fileURLToPath(new URL("../client", import.meta.url));');
    lines.push("await createNodeServer(runtime, {");
    lines.push(`  port: Number(process.env.PORT ?? ${input.node.port}),`);
    lines.push(`  hostname: process.env.HOST ?? ${JSON.stringify(input.node.hostname)},`);
    lines.push("  staticDir,");
    lines.push("});");
  }
  lines.push("");

  return lines.join("\n");
}

/** 生成临时文件的目录：`node_modules/.vultro`（与 Vite 的 `.vite` 一致）。 */
function generatedDir(rootDir: string): string {
  return join(rootDir, "node_modules", ".vultro");
}

/** 写入 `node_modules/.vultro/node-entry.ts`。 */
export function writeNodeEntry(input: NodeEntryInput): string {
  const directory = generatedDir(input.rootDir);
  mkdirSync(directory, { recursive: true });
  const entryPath = join(directory, "node-entry.ts");
  writeFileSync(entryPath, renderNodeEntry(input), "utf8");
  return entryPath;
}

/**
 * 写入 jiti 启动器。
 *
 * Node 原生 type stripping 不支持参数属性等语法，而项目源码（以及
 * `@vultro/*`）都可能用到；jiti 用 oxc 转译后再加载，dev 不需要先构建。
 */
export function writeNodeRunner(rootDir: string): string {
  const directory = generatedDir(rootDir);
  mkdirSync(directory, { recursive: true });
  const runnerPath = join(directory, "node-runner.mjs");
  writeFileSync(
    runnerPath,
    `import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
await jiti.import("./node-entry.ts");
`,
    "utf8",
  );
  return runnerPath;
}

/** 启动 Node 子进程（stdout / stderr 转发到 Vite logger）。 */
export function startNodeBackend(options: {
  runnerPath: string;
  cwd: string;
  onLog: (line: string) => void;
  onError: (error: unknown) => void;
}): ChildProcess {
  const child = spawn(process.execPath, [options.runnerPath], {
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

/** 读取 schema 源码，用于判断默认导出还是具名导出。 */
function readSchemaSource(filePath: string): string {
  try {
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
