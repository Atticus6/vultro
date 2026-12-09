import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ComponentDefinitionInput } from "@vultro/core";

/**
 * Loads the component registry from the codegen-generated `components.manifest.json`
 * (`node_modules/.vultro/`).
 *
 * Following `@concavejs/cli`: _generated only stores the component manifest, and the
 * runtime dynamically imports the component modules listed there and assembles the
 * structure `createRuntime({ components })` expects. This function serves Bun entries
 * that bypass the Vite plugin (for example apps/custom).
 */
export interface ComponentManifestEntry {
  componentPath: string;
  parentPath: string;
  name: string;
  schemaPath?: string;
  schemaExportName?: "default" | "schema";
  modules: Array<{ name: string; filePath: string }>;
}

/** Component manifest location: `node_modules/.vultro/` in the convex project root. */
export function componentsManifestPath(convexDir: string): string {
  return join(
    resolve(convexDir, ".."),
    "node_modules",
    ".vultro",
    "components.manifest.json",
  );
}

/** Loads the manifest and returns an object `createRuntime({ components })` can use directly. */
export async function loadComponentsFromManifest(
  convexDir: string,
): Promise<Record<string, ComponentDefinitionInput>> {
  const manifestPath = componentsManifestPath(convexDir);
  if (!existsSync(manifestPath)) {
    throw new Error(
      `Component manifest not found: ${manifestPath}. Run \`vultro codegen\` (or \`bun run codegen\`) first to generate it.`,
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    entries: ComponentManifestEntry[];
  };
  // Paths in the manifest are relative to `convex/_generated/` (the same base used when generating).
  const baseDir = join(convexDir, "_generated");
  const nodes = new Map<string, ComponentDefinitionInput>();

  const importModule = async (filePath: string): Promise<Record<string, unknown>> => {
    const url = pathToFileURL(resolve(baseDir, filePath)).href;
    // The specifier only exists at runtime (it comes from the manifest above), so no
    // bundler can analyze it. `@vite-ignore` is required here: Vite transforms every
    // `@vultro/*` source that a Bun / Node dev entry loads through `ssrLoadModule`
    // and otherwise prints an "import-analysis" warning for this call, even though the
    // generated entry registers components with static imports and never runs it.
    return (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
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
