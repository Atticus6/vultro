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
 * Cloud Worker 打包器（基于 Vite）
 * ============================================================================
 *
 * 直接复用 Vite（Vite 8 内置 Rolldown）把 Vultro 入口、`convex/` 业务函数与
 * 组件打成 `workerd` 可加载的 ESM + 原生 `.wasm` 模块列表，不再额外依赖 `esbuild`。
 *
 * 为什么不能沿用 Bun / Node 的 `wasmModulePlugin`（base64 + `new WebAssembly.Module`）：
 * - `workerd` 安全策略禁止在运行时动态编译 Wasm（`Wasm code generation disallowed`）；
 * - 必须把 `.wasm` 作为独立二进制资产输出，保留 `import mod from "./xxx.wasm"`
 *   外部引用，并在 `workerd.capnp` 中声明 `(name = "...", wasm = embed "...")`，
 *   由 `workerd` 在加载阶段预编译。
 */

/** `bundleCloudWorker` 的输入选项。 */
export interface BundleCloudWorkerOptions {
  /** 项目根目录。 */
  rootDir: string;
  /** 打包输出目录（`worker.mjs` 与 `.wasm` 资源写到这里）。 */
  outDir: string;
  /** `.capnp` 文件所在目录，用于计算 `embedPath` 相对路径；默认等于 `outDir`。 */
  capnpDir?: string;
  /** 入口文件路径；与 `entryCode` 二选一。 */
  entryFile?: string;
  /** 内存中的入口源码；与 `entryFile` 二选一。 */
  entryCode?: string;
  /** 使用 `entryCode` 时的模块解析基准目录，默认 `rootDir`。 */
  resolveDir?: string;
  /** 额外保持 external 的模块匹配。 */
  external?: string[];
  /** 额外 `node_modules` 搜索路径（用于入口位于独立临时目录时解析依赖）。 */
  nodePaths?: string[];
  /** 输出主入口文件名，默认 `"worker.mjs"`。 */
  entryFileName?: string;
  /** 是否开启代码压缩，默认 `false`（开发与排障更清晰）。 */
  minify?: boolean;
  /** 是否生成 sourcemap，默认 `true`。 */
  sourcemap?: boolean;
  /** 每次构建前是否清空 `outDir`，默认 `true`（避免残留过期 `.wasm` hash 文件）。 */
  cleanOutDir?: boolean;
  /** Vite 构建日志级别，默认 `"silent"`。 */
  logLevel?: "info" | "warn" | "error" | "silent";
}

/** `bundleCloudWorker` 的输出产物描述。 */
export interface BundleCloudWorkerResult {
  /** 主 Worker 文件绝对路径（`outDir/worker.mjs`）。 */
  entryPath: string;
  /** 可直接传给 `buildVultroCapnpConfig({ modules })` 的模块清单。 */
  modules: WorkerdModuleSpec[];
  /** 提取出的所有 `.wasm` 文件绝对路径。 */
  wasmFiles: string[];
  /** 构建耗时（毫秒）。 */
  durationMs: number;
}

const VIRTUAL_ASSET_PREFIX = "\0vultro-cloud-asset:";
const TEXT_ASSET_EXTENSIONS = new Set([".txt", ".html", ".sql"]);

/**
 * 使用 Vite 把 Cloud Worker 入口及其依赖打包到 `outDir`，
 * 返回 `workerd.capnp` 所需的模块清单。
 */
export async function bundleCloudWorker(
  options: BundleCloudWorkerOptions,
): Promise<BundleCloudWorkerResult> {
  if (!options.entryFile && options.entryCode === undefined) {
    throw new Error("bundleCloudWorker 需要提供 entryFile 或 entryCode。");
  }

  // 动态加载 Vite：仅使用 `resolveWorkerdBinary` / `startWorkerd` 的运行场景
  // 不会触及打包器，从而无需强制把 `vite` 放进运行时 `dependencies`。
  let viteBuild: typeof import("vite").build;
  try {
    ({ build: viteBuild } = await import("vite"));
  } catch (error) {
    throw new Error(
      `bundleCloudWorker 需要 Vite，请确认已安装 vite 依赖：${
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
      // 入口文件的所在目录和入口文件本身都要保护：目录覆盖「outDir 是入口
      // 父目录」的情况，文件本身覆盖「outDir 恰好等于入口文件路径」的极端
      // 配置错误——否则 rmSync 会把还没打包的入口源码直接删掉。
      ...(entryPathAbs ? [dirname(entryPathAbs), entryPathAbs] : []),
    ];
    for (const protectedDir of protectedDirs) {
      // 词法路径与 canonical（realpath）路径都要检查：符号链接场景下，
      // outDir 内的链接目录 realpath 指向 outDir 之外，仅按 canonical 判断
      // 会漏掉「rmSync 删掉链接本身、后续构建读不到入口」的情况；
      // 反过来，通过链接别名指向 outDir 的场景只有 canonical 能识别。
      for (const protectedVariant of [
        resolve(protectedDir),
        canonicalPath(protectedDir),
      ]) {
        for (const outDirVariant of [lexicalOutDir, canonicalOutDir]) {
          if (isSameOrParentDir(outDirVariant, protectedVariant)) {
            throw new Error(
              `bundleCloudWorker 拒绝清空 outDir（${outDir}），因为它包含或等于受保护目录（${protectedDir}）。`,
            );
          }
        }
      }
    }
    rmSync(outDir, { recursive: true, force: true });
  }
  mkdirSync(outDir, { recursive: true });

  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  // 即使包自己的 `node_modules` 不存在也要保留这个解析锚点：Bun 的 hoisted
  // 安装会把 workspace 依赖链接到仓库根 `node_modules`，从包目录向上查找
  // 即可命中。之前只在目录存在时才加入，导致干净安装（CI）下入口位于
  // /tmp 时无法解析 `@vultro/core`。
  const fallbackNodeModules = join(packageRoot, "node_modules");
  // 不能写 `new URL("./worker.ts", import.meta.url)`：Vite/Rolldown 会把这种
  // 字面量当作静态资产，把源码 `worker.ts` 原样复制进 dist/assets。这里按
  // 当前模块的扩展名动态推导：源码阶段得到 worker.ts，发布产物阶段得到
  // 同目录的 worker.js。
  const moduleFile = fileURLToPath(import.meta.url);
  const workerEntryAbs = join(dirname(moduleFile), `worker${extname(moduleFile)}`);
  const nodePaths = [...(options.nodePaths ?? []), fallbackNodeModules];

  const entryFileName = options.entryFileName ?? "worker.mjs";
  // .wasm 资产固定输出在输出根目录；入口 chunk 可能位于子目录
  // （entryFileName 带 `/`），此时导入必须写成从入口到根的相对路径，
  // 否则 workerd 按导入方所在目录解析会找不到模块。
  const wasmImportPrefix = entryFileName.includes("/")
    ? `${toPosix(relative(dirname(entryFileName), "."))}/`
    : "./";
  const entryTarget = options.entryFile
    ? resolve(rootDir, options.entryFile)
    : join(resolveDir, "__vultro_cloud_entry__.ts");
  const isVirtualEntry = !options.entryFile;

  // `node:*` 由 workerd `nodejs_compat` 内置提供；`cloudflare:*` / `workerd:*`
  // 由 workerd 运行时本身提供，绝不能被打包器内联或改写。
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

      // 原生 .wasm 导入：提取为独立资产并改写成 `./xxx-<hash>.wasm` 外部模块，
      // 保留 default 导入语义以匹配 workerd 原生 Wasm 模块协议。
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

      // 文本 / 二进制静态资源（虚拟 id 以 `.mjs` 结尾，确保 Vite/Rolldown 按 ESM 处理）。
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

      // 入口位于独立临时目录（无本地 node_modules）时，回退到 nodePaths 解析。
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
    // 兼容部分静态依赖包对 `process.env.NODE_ENV` 的读取。
    define: {
      "process.env.NODE_ENV": JSON.stringify(
        options.minify ? "production" : "development",
      ),
    },
    ssr: {
      target: "webworker",
      noExternal: true,
      // Vite 7/8 不会把顶层 resolve.conditions/mainFields 继承给 SSR 环境，必须显式写在这里。
      resolve: {
        conditions: ["workerd", "worker", "browser"],
        mainFields: ["browser", "module", "main"],
      },
    },
    build: {
      ssr: entryTarget,
      // Vite SSR 构建默认关闭资产落盘；开启后 `generateBundle` 发出的 `.wasm`
      // 才会随 `worker.mjs` 一起写入 `outDir`。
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
  // 入口 chunk 必须用产物元数据识别：entryFileName 支持 `[hash]` 等
  // Rolldown 模式，按字面文件名匹配在展开后必然失配，还会把假路径
  // 塞进 workerd 清单。找不到入口 chunk 直接构建失败。
  const entryChunk =
    emittedChunks.find((item) => item.isEntry) ??
    emittedChunks.find((item) => item.fileName === entryFileName);
  if (!entryChunk) {
    throw new Error(
      `bundleCloudWorker 未能在构建产物中找到入口 chunk（${entryFileName}）。`,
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
    // 传入 `<parent>/__vultro_anchor__.js`，让 Vite 按当前环境的 conditions
    // 从 `<parent>/node_modules` 查找目标包。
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
