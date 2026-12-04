import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

/**
 * `node_modules/.vultro/components.manifest.json` 的读取与入口代码生成。
 *
 * 参考 `@concavejs/cli`：_generated 里只放组件清单（数据），运行时注册由
 * 入口在编译期用静态 import 组装，不再生成 `components.ts`。
 */

export interface ComponentManifestEntry {
  componentPath: string;
  parentPath: string;
  name: string;
  schemaPath?: string;
  schemaExportName?: "default" | "schema";
  modules: Array<{ name: string; filePath: string }>;
}

interface ComponentManifest {
  entries: ComponentManifestEntry[];
}

interface ComponentNode {
  schema: string;
  modules: Array<[string, string]>;
  children: Array<[string, ComponentNode]>;
}

function vitePath(rootDir: string, filePath: string): string {
  return `/${relative(rootDir, filePath).split(sep).join("/")}`;
}

/** 把 manifest 里的相对路径解析成绝对路径。 */
function manifestPath(convexDir: string, relativePath: string): string {
  return resolve(join(convexDir, "_generated"), relativePath);
}

/** 组件 manifest 位置：convex 项目根目录的 `node_modules/.vultro/`。 */
function manifestFile(convexDir: string): string {
  return resolve(convexDir, "..", "node_modules", ".vultro", "components.manifest.json");
}

function renderNode(node: ComponentNode, pad: string): string {
  const childPad = `${pad}  `;
  const modules = node.modules
    .map(([name, variable]) => `${childPad}${JSON.stringify(name)}: ${variable}`)
    .join(",\n");
  const children = node.children
    .map(
      ([name, child]) =>
        `${childPad}${JSON.stringify(name)}: ${renderNode(child, childPad)}`,
    )
    .join(",\n");
  return [
    "{",
    `${childPad}schema: ${node.schema},`,
    `${childPad}modules: {`,
    modules,
    `${childPad}},`,
    `${childPad}components: {`,
    children,
    `${childPad}}`,
    `${pad}}`,
  ].join("\n");
}

/**
 * 生成入口里的组件注册代码。
 *
 * 返回的是若干行源码：`import * as ...` + `const components = { ... }`。
 * 所有 import 都是静态的，Vite 会把 npm 组件模块一起打进产物。
 */
export function renderComponentRegistration(
  rootDir: string,
  convexDir: string,
  absolutePaths = false,
): string[] {
  const manifestFilePath = manifestFile(convexDir);
  if (!existsSync(manifestFilePath)) return ["const components = {};", ""];

  const resolveImport = (absPath: string): string =>
    absolutePaths ? absPath.split(sep).join("/") : vitePath(rootDir, absPath);

  const manifest = JSON.parse(
    readFileSync(manifestFilePath, "utf8"),
  ) as ComponentManifest;
  const lines: string[] = [];
  const nodes = new Map<string, ComponentNode>();
  let importIndex = 0;

  for (const entry of manifest.entries) {
    let schema = "undefined";
    if (entry.schemaPath) {
      const variable = `__component_${importIndex++}_schema`;
      lines.push(
        `import * as ${variable} from ${JSON.stringify(
          resolveImport(manifestPath(convexDir, entry.schemaPath)),
        )};`,
      );
      schema = `${variable}.${entry.schemaExportName ?? "default"}`;
    }
    const modules: Array<[string, string]> = [];
    for (const module of entry.modules) {
      const variable = `__component_${importIndex++}_module`;
      lines.push(
        `import * as ${variable} from ${JSON.stringify(
          resolveImport(manifestPath(convexDir, module.filePath)),
        )};`,
      );
      modules.push([module.name, variable]);
    }
    nodes.set(entry.componentPath, { schema, modules, children: [] });
  }

  for (const entry of manifest.entries) {
    if (!entry.parentPath) continue;
    const parent = nodes.get(entry.parentPath);
    parent?.children.push([entry.name, nodes.get(entry.componentPath)!]);
  }

  const roots = manifest.entries.filter((entry) => !entry.parentPath);
  const objectLines = roots.map(
    (entry) =>
      `  ${JSON.stringify(entry.name)}: ${renderNode(nodes.get(entry.componentPath)!, "  ")}`,
  );
  lines.push("const components = {", objectLines.join(",\n"), "};", "");
  return lines;
}
