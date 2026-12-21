/** 静态检查并合并 Nitro 配置，只编辑模块注册位置，不执行用户配置。 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseSync, type ESTree } from "rolldown/utils";

/** 查找 Nitro/c12 支持的项目配置文件；保留已有文件名和位置。 */
export function findNitroConfig(rootDir: string): string | undefined {
  const extensions = [
    "js",
    "ts",
    "mjs",
    "cjs",
    "mts",
    "cts",
    "json",
    "jsonc",
    "json5",
    "yaml",
    "yml",
    "toml",
  ];
  return ["nitro.config", ".config/nitro", ".config/nitro.config"]
    .flatMap((name) => extensions.map((extension) => `${name}.${extension}`))
    .find((file) => existsSync(join(rootDir, file)));
}

/** 在现有配置里注册 Vultro，保留格式和其他模块；无法安全修改时返回 undefined。 */
export function addVultroNitroModule(file: string, source: string): string | undefined {
  if (!/\.[cm]?[jt]s$/.test(file)) {
    // 数据格式的配置无法导入模块工厂，交由用户选择合适的挂载前缀并手动配置。
    return undefined;
  }
  const parsed = parseSync(file, source, { astType: "ts" });
  if (parsed.errors.length) return undefined;
  const { body } = parsed.program;
  const declaration = body.find(
    (statement) => statement.type === "ExportDefaultDeclaration",
  );
  let config: ESTree.ExportDefaultDeclarationKind | ESTree.Argument | undefined =
    declaration?.declaration;
  if (config?.type === "Identifier") {
    const name = config.name;
    const variable = body
      .flatMap((statement) =>
        statement.type === "VariableDeclaration" && statement.kind === "const"
          ? statement.declarations
          : [],
      )
      .find(({ id }) => id.type === "Identifier" && id.name === name);
    config = variable?.init ?? undefined;
  }
  if (config?.type === "CallExpression" && config.callee.type === "Identifier") {
    const name = config.callee.name;
    const definesNitro =
      name === "defineNitroConfig" ||
      body.some(
        (statement) =>
          statement.type === "ImportDeclaration" &&
          (statement.source.value === "nitro" ||
            statement.source.value === "nitro/config") &&
          statement.specifiers.some(
            (specifier) =>
              specifier.type === "ImportSpecifier" &&
              specifier.imported.type === "Identifier" &&
              specifier.imported.name === "defineConfig" &&
              specifier.local.name === name,
          ),
      );
    if (definesNitro) config = config.arguments[0];
  }
  if (config?.type !== "ObjectExpression") return undefined;

  const modules = config.properties.findLast(
    (property) =>
      property.type === "Property" &&
      ((!property.computed &&
        property.key.type === "Identifier" &&
        property.key.name === "modules") ||
        (property.key.type === "Literal" && property.key.value === "modules")),
  );
  if (modules?.type === "Property" && modules.value.type !== "ArrayExpression")
    return undefined;
  const imports = body.filter((node) => node.type === "ImportDeclaration");
  const names = imports
    .filter((node) => node.source.value === "@vultro/nitro")
    .flatMap((node) => node.specifiers.map((specifier) => specifier.local.name));
  if (modules?.type === "Property" && modules.value.type === "ArrayExpression") {
    if (
      modules.value.elements.some((node) => {
        if (node?.type === "Literal") return node.value === "@vultro/nitro";
        const ref = node?.type === "CallExpression" ? node.callee : node;
        return (
          (ref?.type === "Identifier" && names.includes(ref.name)) ||
          (ref?.type === "MemberExpression" &&
            ref.object.type === "Identifier" &&
            names.includes(ref.object.name))
        );
      })
    )
      return source;
    // 动态展开可能已注册同一模块；保留原样，避免重复注册。
    if (modules.value.elements.some((node) => node?.type === "SpreadElement"))
      return undefined;
  }
  if (
    config.properties
      .slice(modules ? config.properties.indexOf(modules) + 1 : 0)
      .some(
        (property) =>
          property.type === "SpreadElement" ||
          (property.type === "Property" &&
            property.computed &&
            property.key.type !== "Literal"),
      )
  )
    return undefined;

  const alias = "vultroNitro";
  const imported = imports
    .filter(
      (node) => node.source.value === "@vultro/nitro" && node.importKind !== "type",
    )
    .flatMap((node) => node.specifiers)
    .find(
      (specifier) =>
        specifier.type === "ImportSpecifier" &&
        specifier.importKind !== "type" &&
        specifier.imported.type === "Identifier" &&
        specifier.imported.name === alias,
    );
  let name = imported?.local.name ?? alias;
  while (!imported && source.includes(name)) name += "Module";
  const entry = `${name}({ prefix: "/convex" })`;
  const array =
    modules?.type === "Property" && modules.value.type === "ArrayExpression"
      ? modules.value
      : undefined;
  const offset = (array?.start ?? config.start) + 1;
  const content = array ? `${entry}, ` : ` modules: [${entry}], `;
  const updated = source.slice(0, offset) + content + source.slice(offset);
  if (imported) return updated;
  const firstStatement = body[0]?.start ?? 0;
  const binding = name === alias ? alias : `${alias} as ${name}`;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  return (
    updated.slice(0, firstStatement) +
    `import { ${binding} } from "@vultro/nitro";${newline}` +
    updated.slice(firstStatement)
  );
}
