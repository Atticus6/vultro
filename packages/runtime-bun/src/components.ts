import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ComponentDefinitionInput } from "@vultro/core";

/**
 * 从 codegen 生成的 `components.manifest.json`（`node_modules/.vultro/`）加载组件注册对象。
 *
 * 参考 `@concavejs/cli`：_generated 里只保存组件清单，运行时按清单动态
 * import 组件模块并组装成 `createRuntime({ components })` 需要的结构。
 * 这个函数用于不经过 Vite 插件的 Bun 入口（例如 apps/custom）。
 */
export interface ComponentManifestEntry {
  componentPath: string;
  parentPath: string;
  name: string;
  schemaPath?: string;
  schemaExportName?: "default" | "schema";
  modules: Array<{ name: string; filePath: string }>;
}

/** 组件 manifest 位置：convex 项目根目录的 `node_modules/.vultro/`。 */
export function componentsManifestPath(convexDir: string): string {
  return join(
    resolve(convexDir, ".."),
    "node_modules",
    ".vultro",
    "components.manifest.json",
  );
}

/** 加载 manifest 并返回 `createRuntime({ components })` 可直接使用的对象。 */
export async function loadComponentsFromManifest(
  convexDir: string,
): Promise<Record<string, ComponentDefinitionInput>> {
  const manifestPath = componentsManifestPath(convexDir);
  if (!existsSync(manifestPath)) {
    throw new Error(
      `组件 manifest 不存在：${manifestPath}。请先运行 \`vultro codegen\`（或 \`bun run codegen\`）生成。`,
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    entries: ComponentManifestEntry[];
  };
  // manifest 里的路径相对 `convex/_generated/`（与生成时的基准一致）。
  const baseDir = join(convexDir, "_generated");
  const nodes = new Map<string, ComponentDefinitionInput>();

  const importModule = async (filePath: string): Promise<Record<string, unknown>> => {
    const url = pathToFileURL(resolve(baseDir, filePath)).href;
    return (await import(url)) as Record<string, unknown>;
  };

  for (const entry of manifest.entries) {
    const node: ComponentDefinitionInput = {
      schema: undefined,
      modules: {},
      components: {},
    };
    if (entry.schemaPath) {
      const loaded = await importModule(entry.schemaPath);
      node.schema = loaded[entry.schemaExportName ?? "default"];
    }
    const modules = node.modules;
    for (const module of entry.modules) {
      modules[module.name] = await importModule(module.filePath);
    }
    nodes.set(entry.componentPath, node);
  }

  const roots: Record<string, ComponentDefinitionInput> = {};
  for (const entry of manifest.entries) {
    const node = nodes.get(entry.componentPath)!;
    if (entry.parentPath) {
      const parent = nodes.get(entry.parentPath);
      if (parent) {
        (parent.components as Record<string, ComponentDefinitionInput>)[entry.name] =
          node;
      }
    } else {
      roots[entry.name] = node;
    }
  }
  return roots;
}
