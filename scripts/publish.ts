#!/usr/bin/env bun
/**
 * Publish the workspace `packages/*` to npm.
 *
 * Why not plain `bun publish -r`:
 * - the repo's `package.json#exports` point at `src/*.ts` so Bun tests and Vite
 *   dev consume sources directly, while npm consumers need the built
 *   `dist/*.js` + `.d.ts`;
 * - `bun publish -r` would pack the sources as-is. Instead this creates a
 *   temporary release directory per package containing only `dist/`, the README
 *   and a rewritten `package.json`, then publishes them one by one.
 *
 * Release directory layout:
 *
 * ```text
 * .release/@vultro+core/
 * ├── package.json   exports/bin point into dist, workspace/catalog resolved
 * ├── README.md
 * └── dist/           Vite + tsc output
 * ```
 *
 * Usage:
 *
 * ```bash
 * bun run release:publish          # build and publish
 * bun run release:publish:dry      # build and pack only, no upload
 * ```
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const rootDir = resolve(import.meta.dir, "..");
const packagesDir = join(rootDir, "packages");
const releaseDir = join(rootDir, ".release");
const dryRun = process.argv.includes("--dry-run");

/** Read and parse a JSON file; failures report the exact path. */
function readJson<T>(path: string): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    throw new Error(
      `Cannot read JSON: ${path} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

interface PackageManifest {
  name: string;
  version: string;
  type?: string;
  private?: boolean;
  description?: string;
  exports?: Record<string, unknown>;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, unknown>;
  optionalDependencies?: Record<string, string>;
  publishConfig?: Record<string, unknown>;
  [key: string]: unknown;
}

interface WorkspacePackage {
  dir: string;
  manifest: PackageManifest;
}

const rootManifest = readJson<{
  version: string;
  catalog?: Record<string, string>;
}>(join(rootDir, "package.json"));
const catalog = rootManifest.catalog ?? {};

const packages: WorkspacePackage[] = readdirSync(packagesDir, {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => {
    const dir = join(packagesDir, entry.name);
    return {
      dir,
      manifest: readJson<PackageManifest>(join(dir, "package.json")),
    };
  });

const packageByName = new Map(packages.map((pkg) => [pkg.manifest.name, pkg]));

if (packages.length === 0) {
  throw new Error("No publishable packages under packages/.");
}

// Every published package must match the root version: `bumpp --recursive`
// bumps them together and the tag is created from the root version, so a
// mismatch would publish dependencies pointing at the wrong versions.
for (const pkg of packages) {
  if (pkg.manifest.version !== rootManifest.version) {
    throw new Error(
      `Package ${pkg.manifest.name} has version ${pkg.manifest.version} but the root version is ${rootManifest.version}; run the release command first.`,
    );
  }
}

/**
 * Resolve `workspace:*` / `catalog:` into concrete versions npm understands.
 *
 * The release directory is no longer part of the workspace, so npm will not
 * expand these protocols for us; leaving them unresolved makes installers fail
 * with "Unsupported URL Type workspace:".
 */
function resolveDependencySpec(name: string, spec: string): string {
  if (spec.startsWith("workspace:")) {
    const target = packageByName.get(name);
    if (!target) {
      throw new Error(
        `Dependency ${name} uses the workspace: protocol but no such package exists under packages/.`,
      );
    }
    return target.manifest.version;
  }
  if (spec.startsWith("catalog:")) {
    const key = spec.slice("catalog:".length);
    if (key !== "" && key !== "default") {
      throw new Error(
        `Dependency ${name} uses an unsupported catalog name: ${spec}`,
      );
    }
    const version = catalog[name];
    if (!version) {
      throw new Error(
        `Dependency ${name} uses catalog: but the root package.json#catalog has no such entry.`,
      );
    }
    return version;
  }
  return spec;
}

/** Resolve the workspace / catalog protocols inside a dependency map. */
function resolveDependencyMap(
  deps: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!deps) return undefined;
  return Object.fromEntries(
    Object.entries(deps).map(([name, spec]) => [
      name,
      resolveDependencySpec(name, spec),
    ]),
  );
}

/**
 * Build the exports map used for publishing.
 *
 * - `./src/foo.ts` → `{ types: "./dist/foo.d.ts", import: "./dist/foo.js" }`;
 * - wildcards stay wildcards (`./components/*` → `./dist/components/*.js`);
 * - static assets such as CSS are copied into `dist/` and repointed;
 * - `./package.json` is kept as-is;
 * - TS exports outside `src/` (such as `@vultro/core/test`) are dropped from the
 *   release so repo-internal test helpers never reach npm users.
 */
function stageExports(
  pkg: WorkspacePackage,
  stageDir: string,
): Record<string, unknown> | undefined {
  if (!pkg.manifest.exports) return undefined;
  const exportsMap: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(pkg.manifest.exports)) {
    if (typeof value !== "string") {
      // Every package currently uses the string form; fail loudly on a
      // conditional export instead of silently dropping configuration.
      throw new Error(
        `exports["${key}"] of package ${pkg.manifest.name} is not a string.`,
      );
    }

    if (value === "./package.json") {
      exportsMap[key] = value;
      continue;
    }

    if (!value.startsWith("./src/")) {
      // core's `./test` points at test/helpers.ts and is only for in-repo tests.
      continue;
    }

    if (/\.(?:ts|tsx)$/.test(value)) {
      const relativePath = value.slice("./src/".length);
      const jsPath = `./dist/${relativePath.replace(/\.(?:ts|tsx)$/, ".js")}`;
      const dtsPath = `./dist/${relativePath.replace(/\.(?:ts|tsx)$/, ".d.ts")}`;
      exportsMap[key] = {
        types: dtsPath,
        import: jsPath,
        default: jsPath,
      };
      continue;
    }

    // Non-TS assets such as CSS: copy into dist and point at the new location.
    const relativePath = value.slice("./src/".length);
    if (relativePath.includes("*")) {
      throw new Error(
        `Static asset exports of package ${pkg.manifest.name} do not support wildcards: ${value}`,
      );
    }
    const sourcePath = join(pkg.dir, value);
    const targetPath = join(stageDir, "dist", relativePath);
    mkdirSync(dirname(targetPath), { recursive: true });
    cpSync(sourcePath, targetPath);
    exportsMap[key] = `./dist/${relativePath}`;
  }

  return exportsMap;
}

/** Build the bin map used for publishing: `./src/index.ts` → `./dist/index.js`. */
function stageBin(pkg: WorkspacePackage): Record<string, string> | undefined {
  if (!pkg.manifest.bin) return undefined;
  const bin: Record<string, string> = {};
  for (const [name, value] of Object.entries(pkg.manifest.bin)) {
    if (value.startsWith("./src/") && /\.(?:ts|tsx)$/.test(value)) {
      const relativePath = value.slice("./src/".length);
      bin[name] = `./dist/${relativePath.replace(/\.(?:ts|tsx)$/, ".js")}`;
    } else {
      bin[name] = value;
    }
  }
  return bin;
}

/**
 * Order by dependency: a package is published after the packages it depends on.
 *
 * npm does not require this, but a topological order makes the first install,
 * failed retries and the dependency graph on the registry easier to follow.
 */
function topologicalOrder(): WorkspacePackage[] {
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: WorkspacePackage[] = [];

  function visit(pkg: WorkspacePackage) {
    if (visited.has(pkg.manifest.name)) return;
    if (visiting.has(pkg.manifest.name)) {
      throw new Error(
        `Workspace dependency cycle detected: ${pkg.manifest.name}`,
      );
    }
    visiting.add(pkg.manifest.name);
    const dependencyNames = new Set([
      ...Object.keys(pkg.manifest.dependencies ?? {}),
      ...Object.keys(pkg.manifest.peerDependencies ?? {}),
      ...Object.keys(pkg.manifest.optionalDependencies ?? {}),
    ]);
    for (const dependencyName of dependencyNames) {
      const dependency = packageByName.get(dependencyName);
      if (dependency) visit(dependency);
    }
    visiting.delete(pkg.manifest.name);
    visited.add(pkg.manifest.name);
    ordered.push(pkg);
  }

  for (const pkg of packages) visit(pkg);
  return ordered;
}

/** Check whether a version already exists on the registry so a failed run can be retried safely. */
async function versionExists(name: string, version: string): Promise<boolean> {
  const response = await fetch(
    `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`,
  );
  if (response.status === 404) return false;
  if (!response.ok) {
    throw new Error(
      `Failed to query ${name}@${version}: HTTP ${response.status} ${response.statusText}`,
    );
  }
  return true;
}

if (!dryRun && !process.env.NPM_CONFIG_TOKEN && !process.env.NODE_AUTH_TOKEN) {
  throw new Error(
    "Missing npm credentials: set NPM_CONFIG_TOKEN (or NODE_AUTH_TOKEN) before publishing.",
  );
}

rmSync(releaseDir, { recursive: true, force: true });

for (const pkg of topologicalOrder()) {
  const stageDir = join(
    releaseDir,
    pkg.manifest.name.replace(/^@/, "").replace(/\//g, "+"),
  );

  if (!existsSync(join(pkg.dir, "dist"))) {
    throw new Error(
      `Package ${pkg.manifest.name} has no dist/; run \`bun run build:packages\` first.`,
    );
  }

  mkdirSync(stageDir, { recursive: true });
  cpSync(join(pkg.dir, "dist"), join(stageDir, "dist"), { recursive: true });
  for (const fileName of ["README.md", "CHANGELOG.md", "LICENSE"]) {
    const filePath = join(pkg.dir, fileName);
    if (existsSync(filePath)) cpSync(filePath, join(stageDir, fileName));
  }

  const staged: PackageManifest = structuredClone(pkg.manifest);
  delete staged.private;
  delete staged.scripts;
  delete staged.devDependencies;
  delete staged.files;

  staged.dependencies = resolveDependencyMap(staged.dependencies);
  staged.peerDependencies = resolveDependencyMap(staged.peerDependencies);
  staged.optionalDependencies = resolveDependencyMap(
    staged.optionalDependencies,
  );
  staged.exports = stageExports(pkg, stageDir);
  staged.bin = stageBin(pkg);

  const mainExport = staged.exports?.["."];
  if (mainExport && typeof mainExport === "object" && "types" in mainExport) {
    staged.types = (mainExport as { types?: string }).types;
  }

  writeFileSync(
    join(stageDir, "package.json"),
    `${JSON.stringify(staged, null, 2)}\n`,
  );

  if (
    !dryRun &&
    (await versionExists(pkg.manifest.name, pkg.manifest.version))
  ) {
    console.log(
      `↷ ${pkg.manifest.name}@${pkg.manifest.version} already exists, skipping`,
    );
    continue;
  }

  const command = [
    "bun",
    "publish",
    "--access",
    "public",
    // Always publish to the official registry so a local .npmrc / mirror setup
    // (npmmirror, for example) cannot send the release to the wrong target; the
    // NPM_TOKEN in GitHub Actions only works against npmjs anyway.
    "--registry",
    "https://registry.npmjs.org/",
    ...(dryRun ? ["--dry-run"] : []),
  ];
  console.log(
    `${dryRun ? "⊙" : "↑"} ${pkg.manifest.name}@${pkg.manifest.version}`,
  );
  const result = Bun.spawnSync({
    cmd: command,
    cwd: stageDir,
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to publish ${pkg.manifest.name}@${pkg.manifest.version} (exit code ${result.exitCode}).`,
    );
  }
}

console.log(
  `\nDone: ${packages.length} packages${dryRun ? " (dry-run)" : ""}.`,
);
