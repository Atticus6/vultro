/** 为发布包生成 Node.js 可加载的 ESM 文件，工作区开发仍直接使用 TypeScript。 */
import { access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseSync } from "rolldown/utils";

const packageNames = ["cli", "core", "devtools", "nitro", "test", "vultro"];
const sourceFiles = new Bun.Glob("src/**/*.ts");
const transpiler = new Bun.Transpiler({ loader: "ts", target: "bun" });

for (const name of packageNames) {
  const directory = resolve(import.meta.dir, "../..", name);
  for await (const entry of sourceFiles.scan(directory)) {
    if (entry.endsWith(".d.ts")) continue;

    const source = resolve(directory, entry);
    // Bun 目标保留标准 ESM 的 import.meta.main；Node 目标会把它改成 require.main。
    const typescript = await Bun.file(source).text();
    const javascript = transpiler.transformSync(typescript);
    const { module, errors } = parseSync(source.replace(/\.ts$/, ".js"), javascript);
    if (errors.length)
      throw new Error(`无法解析发布产物 ${source}: ${errors[0]?.message}`);

    // 只改模块导入，不碰脚手架模板或 Nitro 按路径读取的 TypeScript 源文件。
    const imports = [
      ...module.staticImports.map(({ moduleRequest }) => moduleRequest),
      ...module.staticExports.flatMap(({ entries }) =>
        entries.flatMap(({ moduleRequest }) => (moduleRequest ? [moduleRequest] : [])),
      ),
      ...module.dynamicImports.map(({ moduleRequest }) => moduleRequest),
    ].sort((first, second) => second.start - first.start);
    let output = javascript;
    for (const { start, end } of imports) {
      const specifier = javascript.slice(start + 1, end - 1);
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
      const target = specifier.endsWith(".ts") ? specifier : `${specifier}.ts`;
      const exists = await access(resolve(dirname(source), target)).then(
        () => true,
        () => false,
      );
      if (exists)
        output = `${output.slice(0, start + 1)}${target.slice(0, -3)}.js${output.slice(end - 1)}`;
    }

    const shebang = typescript.match(/^#![^\r\n]*\n/)?.[0] ?? "";
    await Bun.write(source.replace(/\.ts$/, ".js"), shebang + output);
  }

  // 保留源码供类型解析与 Nitro 打包，CLI 的可执行入口指向已转译文件。
  const manifest = Bun.file(resolve(directory, "package.json"));
  const pkg: { bin?: Record<string, string>; exports: Record<string, string> } =
    await manifest.json();
  const esmEntry = (entry: string) => entry.replace(/(?<!\.d)\.ts$/, ".js");
  const exports = Object.fromEntries(
    Object.entries(pkg.exports).map(([key, entry]) => [
      key,
      entry === esmEntry(entry) ? entry : { types: entry, default: esmEntry(entry) },
    ]),
  );
  const bin =
    pkg.bin &&
    Object.fromEntries(
      Object.entries(pkg.bin).map(([key, entry]) => [key, esmEntry(entry)]),
    );
  await Bun.write(
    manifest,
    JSON.stringify({ ...pkg, exports, ...(bin && { bin }) }, null, 2) + "\n",
  );
}
