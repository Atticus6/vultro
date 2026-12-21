/** 为每个用例装配独立的 Vultro 内存数据库；官方组件按项目配置递归加载。 */
import { resolve } from "node:path";
import { adaptConvexFunctions } from "@vultro/cli/nitro-shared/convex-functions";
import { loadProject, type ProjectComponent } from "@vultro/cli/project";
import { createHttpHandler, type ComponentDefinitionInput } from "@vultro/core";
import {
  createTestBackend,
  type CreateTestBackendOptions,
  type TestBackend,
} from "@vultro/test";
import * as http from "../convex/http";

let registry:
  | Promise<
      Pick<
        CreateTestBackendOptions,
        "schema" | "modules" | "components" | "crons"
      >
    >
  | undefined;

/** 用项目实际加载的子组件定义装配测试注册表，不手写官方组件内部路径。 */
function registration(component: ProjectComponent): ComponentDefinitionInput {
  return {
    schema: component.rawSchema,
    modules: Object.fromEntries(
      component.modules.map(({ name, raw }) => [name, raw]),
    ),
    components: Object.fromEntries(
      component.children.map((child) => [child.name, registration(child)]),
    ),
  };
}

/** 每个测试都新建 Engine；仅缓存不含运行状态的项目注册表。 */
export async function demoBackend(
  options: Omit<
    CreateTestBackendOptions,
    "modules" | "schema" | "components" | "crons"
  > = {},
) {
  registry ??= loadProject({
    dir: resolve(import.meta.dir, ".."),
    refreshModules: false,
  }).then((project) => {
    if (project.moduleErrors.length) {
      throw new Error(
        project.moduleErrors
          .map(({ relativePath, message }) => `${relativePath}: ${message}`)
          .join("\n"),
      );
    }
    return adaptConvexFunctions({
      schema: project.rawSchema,
      modules: Object.fromEntries(
        project.modules.map(({ name, raw }) => [name, raw]),
      ),
      components: Object.fromEntries(
        project.components.map((component) => [
          component.name,
          registration(component),
        ]),
      ),
      crons: project.crons,
    });
  });
  const backend = createTestBackend({
    ...(await registry),
    http: http.default,
    prefix: "/convex",
    ...options,
  });
  const ready = await backend.ready.catch(async (error) => {
    await backend.close();
    throw error;
  });
  return Object.assign(backend, {
    /** 直接运行真实 HTTP handler，不监听网络端口。 */
    fetch: createHttpHandler(ready),
    async [Symbol.asyncDispose]() {
      await backend.close();
    },
  });
}

/** 推进真实 scheduler，直到断言需要的业务状态就绪。 */
export async function runScheduled<T>(
  backend: TestBackend,
  read: () => Promise<T>,
  done: (value: T) => boolean,
): Promise<T> {
  const deadline = Date.now() + 5000;
  let last: T;
  do {
    await backend.runtime.runDueJobs();
    last = await read();
    if (done(last)) return last;
    await Bun.sleep(20);
  } while (Date.now() < deadline);
  throw new Error(
    `Scheduler did not reach expected state: ${JSON.stringify(last)}`,
  );
}
