import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import type { WorkerdModuleSpec } from "./capnp.ts";

/**
 * ============================================================================
 * Cloud Worker bundler (powered by Vite)
 * ============================================================================
 *
 * Reuses Vite directly (Vite 8 bundles Rolldown) to turn the Vultro entry, the
 * `convex/` business functions and components into a module list of ESM + native
 * `.wasm` that `workerd` can load, without any extra `esbuild` dependency.
 *
 * Why the Bun / Node `wasmModulePlugin` (base64 + `new WebAssembly.Module`) cannot be
 * reused:
 * - `workerd`'s security policy forbids compiling Wasm at runtime
 *   (`Wasm code generation disallowed`);
 * - `.wasm` must be emitted as a separate binary asset, keeping the
 *   `import mod from "./xxx.wasm"` external reference and declaring
 *   `(name = "...", wasm = embed "...")` in `workerd.capnp` so `workerd` precompiles it
 *   at load time.
 */

/** Input options for `bundleCloudWorker`. */
export interface BundleCloudWorkerOptions {
  /** Project root directory. */
  rootDir: string;
  /** Bundle output directory (`worker.mjs` and the `.wasm` assets are written here). */
  outDir: string;
  /** Directory of the `.capnp` file, used to compute relative `embedPath`s; defaults to `outDir`. */
  capnpDir?: string;
  /** Entry file path; mutually exclusive with `entryCode`. */
  entryFile?: string;
  /** In-memory entry source; mutually exclusive with `entryFile`. */
  entryCode?: string;
  /** Module resolution base directory when `entryCode` is used; defaults to `rootDir`. */
  resolveDir?: string;
  /** Additional module patterns kept external. */
  external?: string[];
  /** Additional `node_modules` search paths (to resolve dependencies when the entry lives in a separate temp directory). */
  nodePaths?: string[];
  /** Output main entry file name; defaults to `"worker.mjs"`. */
  entryFileName?: string;
  /** Whether to minify; defaults to `false` (easier to read while developing and debugging). */
  minify?: boolean;
  /** Whether to emit sourcemaps; defaults to `true`. */
  sourcemap?: boolean;
  /** Whether to empty `outDir` before each build; defaults to `true` (avoids stale hashed `.wasm` files). */
  cleanOutDir?: boolean;
  /** Vite build log level; defaults to `"silent"`. */
  logLevel?: "info" | "warn" | "error" | "silent";
}

/** Description of the `bundleCloudWorker` output. */
export interface BundleCloudWorkerResult {
  /** Absolute path of the main Worker file (`outDir/worker.mjs`). */
  entryPath: string;
  /** Module list that can be passed straight to `buildVultroCapnpConfig({ modules })`. */
  modules: WorkerdModuleSpec[];
  /** Absolute paths of all extracted `.wasm` files. */
  wasmFiles: string[];
  /** Build duration in milliseconds. */
  durationMs: number;
}

const VIRTUAL_ASSET_PREFIX = "\0vultro-cloud-asset:";
const TEXT_ASSET_EXTENSIONS = new Set([".txt", ".html", ".sql"]);

/**
 * Bundles the Cloud Worker entry and its dependencies into `outDir` with Vite and
 * returns the module list `workerd.capnp` needs.
 */
export async function bundleCloudWorker(
  options: BundleCloudWorkerOptions,
): Promise<BundleCloudWorkerResult> {
  if (!options.entryFile && options.entryCode === undefined) {
    throw new Error("bundleCloudWorker needs either entryFile or entryCode.");
  }

  // Vite is loaded dynamically: runtimes that only use `resolveWorkerdBinary` /
  // `startWorkerd` never touch the bundler, so `vite` need not be forced into the
  // runtime `dependencies`.
  let viteBuild: typeof import("vite").build;
  try {
    ({ build: viteBuild } = await import("vite"));
  } catch (error) {
    throw new Error(
      `bundleCloudWorker needs Vite; make sure the vite dependency is installed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const startedAt = Date.now();
  const rootDir = resolve(options.rootDir);
  const outDir = resolve(options.outDir);
  const capnpDir = resolve(options.capnpDir ?? outDir);
  const resolveDir = resolve(options.resolveDir ?? rootDir);

  if (options.cleanOutDir !== false && existsSync(outDir)) {
    const lexicalOutDir = resolve(outDir);
    const canonicalOutDir = canonicalPath(outDir);
    const entryPathAbs = options.entryFile
      ? resolve(rootDir, options.entryFile)
      : undefined;
    const protectedDirs = [
      rootDir,
      resolveDir,
      // Both the entry file's directory and the entry file itself must be protected: the
      // directory covers "outDir is the entry's parent directory", and the file itself
      // covers the extreme misconfiguration "outDir equals the entry file path" — otherwise
      // rmSync would delete the entry source before it is bundled.
      ...(entryPathAbs ? [dirname(entryPathAbs), entryPathAbs] : []),
    ];
    for (const protectedDir of protectedDirs) {
      // Both the lexical path and the canonical (realpath) path must be checked: for
      // symlinks, a link directory inside outDir whose realpath points outside would be
      // missed when only canonical paths are compared ("rmSync removes the link itself and
      // later builds cannot read the entry"); conversely, an alias pointing at outDir can
      // only be detected through the canonical path.
      for (const protectedVariant of [
        resolve(protectedDir),
        canonicalPath(protectedDir),
      ]) {
        for (const outDirVariant of [lexicalOutDir, canonicalOutDir]) {
          if (isSameOrParentDir(outDirVariant, protectedVariant)) {
            throw new Error(
              `bundleCloudWorker refuses to empty outDir (${outDir}) because it contains or equals a protected directory (${protectedDir}).`,
            );
          }
        }
      }
    }
    rmSync(outDir, { recursive: true, force: true });
  }
  mkdirSync(outDir, { recursive: true });

  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  // Keep this resolution anchor even when the package's own `node_modules` is missing:
  // Bun's hoisted install links workspace dependencies into the repository root
  // `node_modules`, which upward lookup from the package directory finds. Adding it only
  // when the directory existed broke resolving `@vultro/core` for an entry living in /tmp
  // after a clean install (CI).
  const fallbackNodeModules = join(packageRoot, "node_modules");
  // Do not write `new URL("./worker.ts", import.meta.url)`: Vite/Rolldown treats such a
  // literal as a static asset and copies the `worker.ts` source into dist/assets verbatim.
  // The extension is derived dynamically from the current module instead: the source stage
  // yields worker.ts and the published artifact stage yields worker.js next to it.
  const moduleFile = fileURLToPath(import.meta.url);
  const workerEntryAbs = join(dirname(moduleFile), `worker${extname(moduleFile)}`);
  const nodePaths = [...(options.nodePaths ?? []), fallbackNodeModules];

  const entryFileName = options.entryFileName ?? "worker.mjs";
  // .wasm assets are always emitted into the output root; the entry chunk may live in a
  // subdirectory (when entryFileName contains `/`), in which case the import must be a
  // relative path from the entry to the root, otherwise workerd resolves it relative to the
  // importing file and cannot find the module.
  const wasmImportPrefix = entryFileName.includes("/")
    ? `${toPosix(relative(dirname(entryFileName), "."))}/`
    : "./";
  const entryTarget = options.entryFile
    ? resolve(rootDir, options.entryFile)
    : join(resolveDir, "__vultro_cloud_entry__.ts");
  const isVirtualEntry = !options.entryFile;

  // `node:*` is provided by workerd's built-in `nodejs_compat`; `cloudflare:*` /
  // `workerd:*` come from the workerd runtime itself and must never be inlined or
  // rewritten by the bundler.
  const externalMatchers: Array<string | RegExp> = [
    /^node:/,
    /^cloudflare:/,
    /^workerd:/,
    ...(options.external ?? []).map(toExternalMatcher),
  ];

  const wasmAssets = new Map<string, { fileName: string; bytes: Uint8Array }>();
  const inlineAssets = new Map<string, string>();
  let nextInlineAssetId = 0;

  const cloudWorkerPlugin: Plugin = {
    name: "vultro:cloud-worker",
    enforce: "pre",
    async resolveId(source, importer) {
      if (isVirtualEntry && source === entryTarget) {
        return entryTarget;
      }

      const [cleanSource, query] = splitQuery(source);

      // Native .wasm imports: extracted into a separate asset and rewritten to the
      // external module `./xxx-<hash>.wasm`, keeping default-import semantics to match
      // workerd's native Wasm module protocol.
      if (cleanSource.endsWith(".wasm") && !query) {
        const resolved = await resolveWithFallback(
          source,
          importer,
          nodePaths,
          (src, imp) => this.resolve(src, imp, { skipSelf: true }),
        );
        if (!resolved?.id) return null;
        const absPath = splitQuery(resolved.id)[0];
        let asset = wasmAssets.get(absPath);
        if (!asset) {
          const bytes = readFileSync(absPath);
          const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
          const fileName = `${basename(absPath, ".wasm")}-${hash}.wasm`;
          asset = { fileName, bytes };
          wasmAssets.set(absPath, asset);
        }
        return { id: `${wasmImportPrefix}${asset.fileName}`, external: true };
      }

      // Text / binary static assets (the virtual id ends with `.mjs` so Vite/Rolldown
      // treats it as ESM).
      const ext = extensionOf(cleanSource);
      if (!query && (TEXT_ASSET_EXTENSIONS.has(ext) || ext === ".bin")) {
        const resolved = await resolveWithFallback(
          source,
          importer,
          nodePaths,
          (src, imp) => this.resolve(src, imp, { skipSelf: true }),
        );
        if (!resolved?.id) return null;
        const absPath = splitQuery(resolved.id)[0];
        const virtualId = `${VIRTUAL_ASSET_PREFIX}${nextInlineAssetId++}.mjs`;
        inlineAssets.set(virtualId, absPath);
        return virtualId;
      }

      // When the entry lives in a separate temp directory (no local node_modules), fall
      // back to resolving through nodePaths.
      if (
        isBareSpecifier(cleanSource) &&
        !matchesExternal(cleanSource, externalMatchers)
      ) {
        const direct = await this.resolve(source, importer, { skipSelf: true });
        if (direct) return direct;
        return await resolveInNodePaths(source, nodePaths, (src, imp) =>
          this.resolve(src, imp, { skipSelf: true }),
        );
      }

      return null;
    },
    load(id) {
      if (isVirtualEntry && id === entryTarget) {
        return options.entryCode ?? "";
      }
      const filePath = inlineAssets.get(id);
      if (filePath) {
        this.addWatchFile(filePath);
        if (extensionOf(filePath) === ".bin") {
          const base64 = readFileSync(filePath).toString("base64");
          return [
            `const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), (c) => c.charCodeAt(0));`,
            "export default bytes;",
          ].join("\n");
        }
        return `export default ${JSON.stringify(readFileSync(filePath, "utf8"))};`;
      }
      return null;
    },
    generateBundle() {
      for (const { fileName, bytes } of wasmAssets.values()) {
        this.emitFile({ type: "asset", fileName, source: bytes });
      }
    },
  };

  const rawOutput = await viteBuild({
    configFile: false,
    root: rootDir,
    logLevel: options.logLevel ?? "silent",
    plugins: [cloudWorkerPlugin],
    resolve: {
      alias: {
        "@vultro/runtime-cloud/worker": workerEntryAbs,
      },
    },
    // Supports static dependency packages that read `process.env.NODE_ENV`.
    define: {
      "process.env.NODE_ENV": JSON.stringify(
        options.minify ? "production" : "development",
      ),
    },
    ssr: {
      target: "webworker",
      noExternal: true,
      // Vite 7/8 does not inherit top-level resolve.conditions/mainFields into the SSR
      // environment, so they must be written explicitly here.
      resolve: {
        conditions: ["workerd", "worker", "browser"],
        mainFields: ["browser", "module", "main"],
      },
    },
    build: {
      ssr: entryTarget,
      // Vite SSR builds do not write assets to disk by default; enabling it makes the
      // `.wasm` files emitted by `generateBundle` land in `outDir` next to `worker.mjs`.
      ssrEmitAssets: true,
      outDir,
      emptyOutDir: false,
      target: "esnext",
      minify: options.minify ?? false,
      sourcemap: options.sourcemap ?? true,
      rollupOptions: {
        external: externalMatchers,
        output: {
          format: "esm",
          entryFileNames: entryFileName,
        },
      },
    },
  });

  const outputs = (Array.isArray(rawOutput) ? rawOutput : [rawOutput]).flatMap((item) =>
    "output" in item ? item.output : [],
  );

  const emittedChunks = outputs.filter((item) => item.type === "chunk") as Extract<
    (typeof outputs)[number],
    { type: "chunk" }
  >[];
  // The entry chunk must be identified through the output metadata: entryFileName supports
  // Rolldown patterns such as `[hash]`, literal file-name matching would always fail after
  // expansion, and a fake path would end up in the workerd module list. Not finding the
  // entry chunk fails the build outright.
  const entryChunk =
    emittedChunks.find((item) => item.isEntry) ??
    emittedChunks.find((item) => item.fileName === entryFileName);
  if (!entryChunk) {
    throw new Error(
      `bundleCloudWorker could not find the entry chunk in the build output (${entryFileName}).`,
    );
  }
  const entryPath = join(outDir, entryChunk.fileName);
  const chunkFiles = emittedChunks
    .filter((item) => /\.(?:m?js|cjs)$/.test(item.fileName))
    .map((item) => join(outDir, item.fileName));
  const orderedChunks = [entryPath, ...chunkFiles.filter((file) => file !== entryPath)];

  const wasmFiles = outputs
    .filter((item) => item.type === "asset" && item.fileName.endsWith(".wasm"))
    .map((item) => join(outDir, item.fileName));

  const modules: WorkerdModuleSpec[] = [
    ...orderedChunks.map((chunkPath) => ({
      name: toPosix(relative(outDir, chunkPath)),
      type: "esModule" as const,
      embedPath: toCapnpEmbedPath(capnpDir, chunkPath),
    })),
    ...wasmFiles.map((wasmPath) => ({
      name: toPosix(relative(outDir, wasmPath)),
      type: "wasm" as const,
      embedPath: toCapnpEmbedPath(capnpDir, wasmPath),
    })),
  ];

  return {
    entryPath,
    modules,
    wasmFiles,
    durationMs: Date.now() - startedAt,
  };
}

type ViteResolveFn = (
  source: string,
  importer: string | undefined,
) => Promise<{ id: string } | null | undefined>;

async function resolveWithFallback(
  source: string,
  importer: string | undefined,
  nodePaths: string[],
  resolver: ViteResolveFn,
): Promise<{ id: string } | null> {
  const direct = await resolver(source, importer);
  if (direct) return direct;
  if (!isBareSpecifier(splitQuery(source)[0])) return null;
  return await resolveInNodePaths(source, nodePaths, resolver);
}

async function resolveInNodePaths(
  source: string,
  nodePaths: string[],
  resolver: ViteResolveFn,
): Promise<{ id: string } | null> {
  for (const nodePath of nodePaths) {
    // Passing `<parent>/__vultro_anchor__.js` makes Vite look up the target package in
    // `<parent>/node_modules` using this environment's conditions.
    const anchor = join(dirname(nodePath), "__vultro_anchor__.js");
    const resolved = await resolver(source, anchor);
    if (resolved) return resolved;
  }
  return null;
}

function splitQuery(id: string): [string, string] {
  const idx = id.indexOf("?");
  if (idx === -1) return [id, ""];
  return [id.slice(0, idx), id.slice(idx)];
}

function extensionOf(filePath: string): string {
  const name = basename(filePath);
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot).toLowerCase();
}

function isBareSpecifier(source: string): boolean {
  return (
    !source.startsWith(".") &&
    !source.startsWith("/") &&
    !source.startsWith("\0") &&
    !source.includes(":")
  );
}

function toExternalMatcher(pattern: string): string | RegExp {
  if (!pattern.includes("*")) return pattern;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function matchesExternal(id: string, matchers: Array<string | RegExp>): boolean {
  return matchers.some((matcher) =>
    typeof matcher === "string"
      ? id === matcher || id.startsWith(`${matcher}/`)
      : matcher.test(id),
  );
}

function canonicalPath(targetPath: string): string {
  try {
    return existsSync(targetPath) ? realpathSync(targetPath) : resolve(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function isSameOrParentDir(candidate: string, target: string): boolean {
  const rel = relative(candidate, target);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

function toPosix(value: string): string {
  return value.split(sep).join("/");
}

function toCapnpEmbedPath(fromDir: string, targetFile: string): string {
  const rel = toPosix(relative(fromDir, targetFile));
  return rel.startsWith(".") ? rel : `./${rel}`;
}
