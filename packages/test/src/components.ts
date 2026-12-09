import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ComponentDefinitionInput } from "@vultro/core";

/**
 * Loads the component registry from codegen's `components.manifest.json` (in
 * `node_modules/.vultro/`).
 *
 * Following `@concavejs/cli`: `_generated` only stores the component manifest,
 * and at runtime the manifest is used to import component modules dynamically
 * and assemble the structure `createRuntime({ components })` expects. This
 * function serves Bun entry points that bypass the Vite plugin (e.g.
 * apps/custom).
 */
export interface ComponentManifestEntry {
  componentPath: string;
  parentPath: string;
  name: string;
  schemaPath?: string;
  schemaExportName?: "default" | "schema";
  modules: Array<{ name: string; filePath: string }>;
}

/** Component manifest location: `node_modules/.vultro/` next to the convex project root. */
export function componentsManifestPath(convexDir: string): string {
  return join(resolve(convexDir, ".."), "node_modules", ".vultro", "components.manifest.json");
}

/** Loads the manifest and returns an object `createRuntime({ components })` can use directly. */
export async function loadComponentsFromManifest(
  convexDir: string,
): Promise<Record<string, ComponentDefinitionInput>> {
  const manifestPath = componentsManifestPath(convexDir);
  if (!existsSync(manifestPath)) {
    throw new Error(
      `Component manifest not found: ${manifestPath}. Run \`vultro codegen\` (or \`bun run codegen\`) first.`,
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    entries: ComponentManifestEntry[];
  };
  // Paths in the manifest are relative to `convex/_generated/`, matching the
  // base used when the manifest was generated.
  const baseDir = join(convexDir, "_generated");
  const nodes = new Map<string, ComponentDefinitionInput>();

  const importModule = async (filePath: string): Promise<Record<string, unknown>> => {
    const url = pathToFileURL(resolve(baseDir, filePath)).href;
    // Runtime-only specifier (from the manifest); keep it out of bundler static
    // analysis so Vite does not warn when this package is pulled into an SSR graph.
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
        (parent.components as Record<string, ComponentDefinitionInput>)[entry.name] = node;
      }
    } else {
      roots[entry.name] = node;
    }
  }
  return roots;
}
