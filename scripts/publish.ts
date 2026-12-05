#!/usr/bin/env bun
/**
 * 发布 workspace 中的 `packages/*` 到 npm。
 *
 * 为什么不直接 `bun publish -r`：
 * - 仓库里的 `package.json#exports` 指向 `src/*.ts`，方便 Bun 测试与 Vite
 *   dev 直接消费源码；npm 消费者需要的是构建后的 `dist/*.js` + `.d.ts`。
 * - `bun publish -r` 会把源码原样打进 tarball。这里为每个包生成一个只含
 *   `dist/`、README 和改写后 `package.json` 的临时发布目录，再逐个 publish。
 *
 * 发布目录结构：
 *
 * ```text
 * .release/@vultro+core/
 * ├── package.json   exports/bin 指向 dist，workspace/catalog 已解析
 * ├── README.md
 * └── dist/           Vite + tsc 产物
 * ```
 *
 * 使用方式：
 *
 * ```bash
 * bun run release:publish          # 构建并发布
 * bun run release:publish:dry      # 只构建与打包，不真正上传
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

/** 读取并解析 JSON 文件；失败时给出明确的路径。 */
function readJson<T>(path: string): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    throw new Error(
      `无法读取 JSON：${path}（${error instanceof Error ? error.message : String(error)}）`,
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
  throw new Error("packages/ 下没有可发布的包。");
}

// 所有发布包必须与根版本一致：bumpp --recursive 会统一提升版本，tag 也按
// 根版本创建；版本不一致时发布出来的依赖关系会指向错误版本。
for (const pkg of packages) {
  if (pkg.manifest.version !== rootManifest.version) {
    throw new Error(
      `包 ${pkg.manifest.name} 的版本 ${pkg.manifest.version} 与根版本 ${rootManifest.version} 不一致，请先运行 release 命令。`,
    );
  }
}

/**
 * 把 `workspace:*` / `catalog:` 解析成 npm 可识别的具体版本。
 *
 * 发布目录不再属于 workspace，npm 不会帮我们展开这两种协议；不解析会
 * 导致安装方直接报 “Unsupported URL Type workspace:”。
 */
function resolveDependencySpec(name: string, spec: string): string {
  if (spec.startsWith("workspace:")) {
    const target = packageByName.get(name);
    if (!target) {
      throw new Error(
        `依赖 ${name} 使用了 workspace: 协议，但 packages/ 中没有该包。`,
      );
    }
    return target.manifest.version;
  }
  if (spec.startsWith("catalog:")) {
    const key = spec.slice("catalog:".length);
    if (key !== "" && key !== "default") {
      throw new Error(`依赖 ${name} 使用了不支持的 catalog 名称：${spec}`);
    }
    const version = catalog[name];
    if (!version) {
      throw new Error(
        `依赖 ${name} 使用了 catalog:，但根 package.json#catalog 中没有该条目。`,
      );
    }
    return version;
  }
  return spec;
}

/** 解析一组依赖里的 workspace / catalog 协议。 */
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
 * 生成发布用的 exports。
 *
 * - `./src/foo.ts` → `{ types: "./dist/foo.d.ts", import: "./dist/foo.js" }`；
 * - 通配符保持通配符（`./components/*` → `./dist/components/*.js`）；
 * - CSS 等静态资产复制到 `dist/` 并改写路径；
 * - `./package.json` 原样保留；
 * - 不在 `src/` 下的 TS 导出（例如 `@vultro/core/test`）不进入发布包，
 *   避免把只适用于仓库内部的测试辅助代码带给 npm 用户。
 */
function stageExports(
  pkg: WorkspacePackage,
  stageDir: string,
): Record<string, unknown> | undefined {
  if (!pkg.manifest.exports) return undefined;
  const exportsMap: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(pkg.manifest.exports)) {
    if (typeof value !== "string") {
      // 当前所有包都使用字符串写法；遇到条件导出时明确失败，避免静默丢配置。
      throw new Error(
        `包 ${pkg.manifest.name} 的 exports["${key}"] 不是字符串。`,
      );
    }

    if (value === "./package.json") {
      exportsMap[key] = value;
      continue;
    }

    if (!value.startsWith("./src/")) {
      // core 的 `./test` 指向 test/helpers.ts，仅用于仓库内部测试。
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

    // CSS 等非 TS 资产：复制到 dist 并指向新位置。
    const relativePath = value.slice("./src/".length);
    if (relativePath.includes("*")) {
      throw new Error(
        `包 ${pkg.manifest.name} 的静态资产导出不支持通配符：${value}`,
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

/** 生成发布用的 bin 映射：`./src/index.ts` → `./dist/index.js`。 */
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
 * 按依赖关系排序：被依赖的包先发布。
 *
 * npm 本身不要求先发依赖，但按拓扑顺序发布可以让首次安装、失败重试和
 * registry 上的依赖关系更直观。
 */
function topologicalOrder(): WorkspacePackage[] {
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: WorkspacePackage[] = [];

  function visit(pkg: WorkspacePackage) {
    if (visited.has(pkg.manifest.name)) return;
    if (visiting.has(pkg.manifest.name)) {
      throw new Error(`检测到 workspace 依赖环：${pkg.manifest.name}`);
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

/** 检查 registry 上是否已经存在某个版本，方便失败后安全重跑。 */
async function versionExists(name: string, version: string): Promise<boolean> {
  const response = await fetch(
    `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`,
  );
  if (response.status === 404) return false;
  if (!response.ok) {
    throw new Error(
      `查询 ${name}@${version} 失败：HTTP ${response.status} ${response.statusText}`,
    );
  }
  return true;
}

if (!dryRun && !process.env.NPM_CONFIG_TOKEN && !process.env.NODE_AUTH_TOKEN) {
  throw new Error(
    "缺少 npm 认证：请设置 NPM_CONFIG_TOKEN（或 NODE_AUTH_TOKEN）后再发布。",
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
      `包 ${pkg.manifest.name} 缺少 dist/，请先运行 \`bun run build:packages\`。`,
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
    console.log(`↷ ${pkg.manifest.name}@${pkg.manifest.version} 已存在，跳过`);
    continue;
  }

  const command = [
    "bun",
    "publish",
    "--access",
    "public",
    // 固定发布到官方 registry，避免本地 .npmrc / 镜像配置（例如 npmmirror）
    // 让发布跑到错误的目标；GitHub Actions 的 NPM_TOKEN 也只对 npmjs 有效。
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
      `发布 ${pkg.manifest.name}@${pkg.manifest.version} 失败（退出码 ${result.exitCode}）。`,
    );
  }
}

console.log(`\n完成：${packages.length} 个包${dryRun ? "（dry-run）" : ""}。`);
