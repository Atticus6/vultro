#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reads the current `@vultro/cli` version.
 *
 * Why not read it in the entry file directly:
 * - `create` / `init` need the same version for the dependencies of new
 *   projects;
 * - keeping it here avoids the scaffold module importing the CLI entry and
 *   creating a cycle.
 *
 * Do not write `new URL("../package.json", import.meta.url)`: Vite inlines that
 * pattern as a data URL, freezing the version into the build output; when a
 * Turbo cache hit is keyed by sources rather than the package.json version, the
 * published CLI would report a stale version. Path joining is used instead, so
 * the package.json next to the file is read at runtime (works for both src/ and
 * dist/).
 */
export function readVersion(): string {
  try {
    const packageJsonPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    );
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      version?: string;
    };
    return packageJson.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}
