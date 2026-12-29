/** 构建适合 npm 从 GitHub Release 安装的 Vultro ESM 安装包。 */
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const outDir = join(root, "dist");
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const entrypoints = [
  ...Object.values(manifest.exports),
  manifest.bin.vultro,
  // 由开发服务器按文件 URL 加载，构建器无法从插件的导入图发现它。
  "src/devtools/client.ts",
  // 虚拟配置通过文件路径导入，不能让构建器裁剪 URL 格式化导出。
  "src/routing.ts",
];
await mkdir(outDir, { recursive: true });
const staging = await mkdtemp(join(outDir, ".pack-"));

/** 将源码入口映射到对应的 ESM 文件。 */
function compiledPath(source) {
  return source.replace(/^\.\/src\//, "./lib/").replace(/\.ts$/, ".js");
}

try {
  await build({
    root,
    configFile: false,
    // 保留开发模式判断，让宿主构建 Worker 时再替换环境变量。
    define: { "import.meta.env.DEV": "import.meta.env?.DEV" },
    build: {
      outDir: join(staging, "lib"),
      target: "esnext",
      minify: false,
      lib: { entry: entrypoints, formats: ["es"] },
      rolldownOptions: {
        // 官方 SDK 由宿主提供，Worker 注册表也必须由宿主插件生成。
        external: [/^(?:node|bun|cloudflare):/, /^convex(?:\/|$)/, /^virtual:/],
        output: {
          // DevTools 依赖与插件相邻的 client.js，保留目录结构。
          preserveModules: true,
          preserveModulesRoot: "src",
          entryFileNames: "[name].js",
        },
      },
    },
  });

  // 包内保留 TypeScript 类型入口，Node 和 Bun 的运行时入口使用已编译的 JS。
  delete manifest.devDependencies;
  delete manifest.scripts;
  manifest.bin.vultro = compiledPath(manifest.bin.vultro);
  manifest.exports = Object.fromEntries(
    Object.entries(manifest.exports).map(([name, source]) => [
      name,
      { types: source, default: compiledPath(source) },
    ]),
  );
  await Promise.all([
    cp(join(root, "src"), join(staging, "src"), { recursive: true }),
    cp(join(root, "README.md"), join(staging, "README.md")),
    writeFile(
      join(staging, "package.json"),
      JSON.stringify(manifest, null, 2) + "\n",
    ),
  ]);
  execFileSync(
    "bun",
    ["pm", "pack", "--filename", join(outDir, "vultro.tgz")],
    {
      cwd: staging,
      stdio: "inherit",
    },
  );
} finally {
  await rm(staging, { recursive: true, force: true });
}
