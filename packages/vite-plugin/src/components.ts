import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

/**
 * Reads `node_modules/.vultro/components.manifest.json` and generates the
 * corresponding entry code.
 *
 * Modelled on `@concavejs/cli`: `_generated` only holds the component manifest
 * (data); the runtime registration is assembled by the entry at compile time
 * from static imports, so no `components.ts` is generated anymore.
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

/** Resolves a relative path from the manifest into an absolute path. */
function manifestPath(convexDir: string, relativePath: string): string {
  return resolve(join(convexDir, "_generated"), relativePath);
}

/** Component manifest location: `node_modules/.vultro/` next to the convex project root. */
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
 * Generates the component registration code that an entry uses.
 *
 * It returns source lines: `import * as ...` followed by
 * `const components = { ... }`. Every import is static, so Vite bundles the
 * npm component modules into the output as well.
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
