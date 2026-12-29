/** 扫描 Convex 函数和组件，生成 Vite 打包用的静态注册表虚拟模块。 */
import type { ComponentDefinitionInput } from "../index.ts";
import { loadProject, type ProjectComponent } from "../cli/project.ts";

/** Vite 虚拟模块导出的 Convex 注册表结构。 */
export interface VultroConvexRegistry {
  prefix: string;
  namespace?: string;
  schema?: unknown;
  modules: Record<string, Record<string, unknown>>;
  components?: Record<string, ComponentDefinitionInput>;
  httpRouters?: unknown[];
  crons?: unknown;
}
import { ensureConvexScaffold } from "./scaffold.ts";

/** 生成虚拟模块。模块加载失败时终止构建，防止部署缺少函数的产物。 */
export async function renderConvexRegistry(
  rootDir: string,
  prefix: string,
  moduleSpecifier: (filePath: string) => string = (filePath) => filePath,
  namespace?: string,
): Promise<string> {
  // 用户项目还没有 convex/ 时，自动创建 todo-list 示例并生成 _generated。
  const scaffold = await ensureConvexScaffold(rootDir);
  if (scaffold) {
    console.log(
      `[vultro] 未找到 convex/，已自动创建 todo-list 示例：${scaffold.files.join(", ")}`,
    );
  }
  const project = await loadProject({
    dir: rootDir,
    refreshModules: true,
    bootstrapGeneratedServer: true,
    moduleVersion: Date.now(),
  });
  if (project.moduleErrors.length) {
    const errors = project.moduleErrors.map(
      ({ relativePath, message }) => `${relativePath}: ${message}`,
    );
    throw new Error(`Convex 模块加载失败：\n${errors.join("\n")}`);
  }

  const imports = new Map<string, string>();
  const importModule = (path: string) => {
    const binding = imports.get(path) ?? `module${imports.size}`;
    imports.set(path, binding);
    return binding;
  };
  const modules = (entries: ProjectComponent["modules"]) =>
    `{${entries
      .filter((entry) => entry.functions.length)
      .map(
        ({ name, filePath }) =>
          `[${JSON.stringify(name)}]: ${importModule(filePath)}`,
      )
      .join(",\n")}}`;
  const exported = (path?: string, name = "default") =>
    path ? `${importModule(path)}.${name}` : "undefined";
  const components = (entries: ProjectComponent[]): string =>
    `{${entries.map((entry) => `[${JSON.stringify(entry.name)}]: ${registration(entry, entry.children)}`).join(",\n")}}`;
  const registration = (
    entry: Pick<
      ProjectComponent,
      "schemaPath" | "schemaExportName" | "modules"
    >,
    children: ProjectComponent[],
  ) => `{
    schema: ${exported(entry.schemaPath, entry.schemaExportName)},
    modules: ${modules(entry.modules)},
    components: ${components(children)},
  }`;

  // http.ts 导出 router 而非直接导出 UDF，因此 CLI 不会把它放进 modules。
  const httpPath = project.sourceFiles.find((path) =>
    /^http\.[^.]+$/.test(path.slice(project.convexDir.length + 1)),
  );
  const code = `export default {
    prefix: ${JSON.stringify(prefix)},
    namespace: ${JSON.stringify(namespace)},
    ...${registration(project, project.components)},
    httpRouters: [${exported(httpPath)}].filter(Boolean),
    crons: ${project.cronsPath ? `(Reflect.get(${importModule(project.cronsPath)}, "default") ?? Reflect.get(${importModule(project.cronsPath)}, "crons"))` : "undefined"},
  };`;
  return [
    ...Array.from(
      imports,
      ([path, binding]) =>
        `import * as ${binding} from ${JSON.stringify(moduleSpecifier(path))};`,
    ),
    code,
  ].join("\n");
}
