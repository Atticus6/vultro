import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  convexCloudUrlSetupLines,
  listConvexSourceFiles,
  type EntryRuntimeOptions,
} from "./entry.ts";
import { renderComponentRegistration } from "./components.ts";

/**
 * Node 运行时的 dev / build 入口生成。
 *
 * 与 Bun 的差别只在运行时包：Node 用 `@vultro/runtime-node`（`node:sqlite` +
 * `node:http` + `ws`）。dev 入口导出 runtime，由 Vite 的 middleware 直接
 * 调用；build 入口仍然是独立 TCP 服务器。
 */

/** 生成 Node 入口需要的项目信息。 */
export interface NodeEntryInput {
  rootDir: string;
  convexDir: string;
  entryOptions?: EntryRuntimeOptions;
  node: { port: number; hostname: string; dataDir: string };
  mode: "dev" | "build";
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
    " * dev：导出 runtime，由 Vite middleware 直接调用；build：独立服务器。",
    " */",
    "",
    input.mode === "dev" ? "" : 'import { fileURLToPath } from "node:url";',
    input.mode === "dev"
      ? 'import { createNodeRuntime } from "@vultro/runtime-node";'
      : 'import { createNodeRuntime, createNodeServer } from "@vultro/runtime-node";',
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
    lines.push("export { runtime };");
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
