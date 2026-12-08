#!/usr/bin/env bun
/**
 * Release build script for a single workspace package.
 *
 * Why Vite:
 * - the repo already uses Vite 8 (Rolldown) as its app builder, so reusing it
 *   transpiles TS / TSX to ESM without adding tsc JS emit or another bundler;
 * - `preserveModules` keeps the `src/` directory structure in the output, which
 *   maps one-to-one onto the `.d.ts` files tsc produces and keeps declarations
 *   from referencing modules that do not exist;
 * - every bare module (`@vultro/*`, `convex`, `node:*`, ...) stays external, so
 *   each published package resolves dependencies through the consumer's own
 *   package manager instead of bundling copies.
 *
 * Type declarations are still produced by `tsc --emitDeclarationOnly`: Vite /
 * Rolldown only handles JS and has no built-in `.d.ts` generation. After the
 * build, `scripts/fix-dts.ts` rewrites the `.ts` relative import specifiers in
 * the declarations.
 */
import { readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { build } from "vite";

const packageDir = process.cwd();
const srcDir = join(packageDir, "src");
const require = createRequire(import.meta.url);

/** Recursively collect every TS / TSX file under `src/` that needs transpiling. */
function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (
      /\.(?:ts|tsx)$/.test(entry) &&
      !entry.endsWith(".d.ts") &&
      !entry.endsWith(".test.ts") &&
      !entry.endsWith(".test.tsx")
    ) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * Entry names are paths relative to `src/` without the extension, for example
 * `src/storage/index.ts` → `storage/index`, producing
 * `dist/storage/index.js`.
 */
const entries = Object.fromEntries(
  collectSourceFiles(srcDir).map((file) => [
    relative(srcDir, file).replace(/\.(?:ts|tsx)$/, ""),
    file,
  ]),
);

if (Object.keys(entries).length === 0) {
  throw new Error(`No buildable TS files under src/ in ${packageDir}.`);
}

/**
 * All bare modules stay external:
 * - relative / absolute paths are in-package modules and must be transpiled by
 *   Vite;
 * - `node:` / `cloudflare:` / `workerd:` are provided by the target runtime;
 * - every other bare package name (workspace packages included) comes from the
 *   consumer's dependency tree.
 */
function isExternal(id: string): boolean {
  return !id.startsWith(".") && !id.startsWith("/") && !id.startsWith("\0");
}

await build({
  configFile: false,
  root: packageDir,
  publicDir: false,
  logLevel: "warn",
  // By default Vite replaces `process.env` with `{}` (a safe default for browser
  // builds). These packages run on Node / Bun / workerd after publishing, so the
  // real environment must survive; otherwise
  // `spawn(..., { env: { ...process.env } })` receives an empty object and every
  // `process.env.VULTRO_*` read comes back undefined.
  define: {
    "process.env": "process.env",
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "esnext",
    minify: false,
    sourcemap: false,
    reportCompressedSize: false,
    // Library output needs no Vite modulepreload polyfill.
    modulePreload: false,
    rollupOptions: {
      input: entries,
      external: isExternal,
      // Keep every entry's exports; otherwise Vite's app build treats an entry
      // as "side effects only" and tree-shakes all library exports away.
      preserveEntrySignatures: "strict",
      output: {
        format: "es",
        // Keep the src directory structure so every module gets its own JS file.
        preserveModules: true,
        preserveModulesRoot: srcDir,
        entryFileNames: "[name].js",
        chunkFileNames: "[name].js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
});

/**
 * Use TypeScript to emit only `.d.ts` files.
 *
 * The local typescript tsc entry is invoked directly so no shell PATH is
 * required; the build script runs inside the package directory, so
 * `tsconfig.build.json` and `outDir` are resolved relative to it.
 */
const tscBin = require.resolve("typescript/bin/tsc");
const declarations = Bun.spawnSync({
  cmd: [
    process.execPath,
    tscBin,
    "-p",
    "tsconfig.build.json",
    "--emitDeclarationOnly",
  ],
  cwd: packageDir,
  stdio: ["inherit", "inherit", "inherit"],
});
if (declarations.exitCode !== 0) {
  process.exit(declarations.exitCode ?? 1);
}

const fixed = Bun.spawnSync({
  cmd: [process.execPath, resolve(import.meta.dir, "fix-dts.ts")],
  cwd: packageDir,
  stdio: ["inherit", "inherit", "inherit"],
});
if (fixed.exitCode !== 0) {
  process.exit(fixed.exitCode ?? 1);
}
