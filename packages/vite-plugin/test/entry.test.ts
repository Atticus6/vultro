import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  RESOLVED_VIRTUAL_ENTRY_ID,
  VIRTUAL_ENTRY_ID,
  listConvexSourceFiles,
  renderVirtualEntry,
  workerFirstRoutes,
} from "../src/entry.ts";
import {
  cleanupTempProjects,
  createTempProject,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

/**
 * 虚拟入口的单元测试：只验证「静态扫描 + 字符串生成」，不启动 Vite。
 * 真实 dev / build 链路会在插件集成测试与 `vite build` 验收里覆盖。
 */

afterEach(() => {
  cleanupTempProjects();
});

describe("virtual:vultro/entry", () => {
  test("扫描 convex/ 时跳过 _generated、测试与配置文件", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(rootDir, "convex/messages.test.ts", "export const x = 1;\n");
    writeProjectFile(rootDir, "convex/convex.config.ts", "export default {};\n");
    // auth.config.ts 只描述身份提供方，不能当函数模块加载。
    writeProjectFile(
      rootDir,
      "convex/auth.config.ts",
      'throw new Error("auth.config must not be loaded");\n',
    );
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );
    writeProjectFile(rootDir, "convex/admin/users.ts", "export const value = 1;\n");

    const files = listConvexSourceFiles(join(rootDir, "convex")).map((file) =>
      file
        .slice(join(rootDir, "convex").length + 1)
        .split("\\")
        .join("/"),
    );

    expect(files).toEqual(["admin/users.ts", "messages.ts", "schema.ts"]);
  });

  test("入口引用 schema / 模块 / components，并带上 runtime 选项", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const code = renderVirtualEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: { prefix: "/v1", docstore: "d1" },
    });

    expect(code).toContain('import { createRuntime } from "@vultro/runtime-cf";');
    expect(code).toContain('import __schema from "/convex/schema.ts";');
    expect(code).toContain('import * as __module_0 from "/convex/messages.ts";');
    // 组件不再由 _generated/components.ts 注册：入口从 manifest 生成静态注册。
    expect(code).toContain("const components = {};");
    expect(code).toContain('"messages": __module_0');
    expect(code).toContain('prefix: "/v1"');
    expect(code).toContain('docstore: "d1"');
    expect(code).toContain("export const VultroDO = runtime.VultroDO;");
    expect(code).toContain("export default runtime.worker;");
    // 不把测试文件 / 配置文件当成模块。
    expect(code).not.toContain("messages.test");
    expect(code).not.toContain("convex.config");
  });

  test("run_worker_first 按 API 前缀展开", () => {
    expect(workerFirstRoutes("/v1")).toContain("/v1/api/*");
    expect(workerFirstRoutes("/v1")).toContain("/v1/health");
    expect(workerFirstRoutes("/v1")).toContain("/v1/.well-known/*");
    expect(workerFirstRoutes("")).toContain("/api/*");
    expect(workerFirstRoutes("")).toContain("/.well-known/*");
    // 尾斜杠不加倍。
    expect(workerFirstRoutes("/")).toContain("/api/*");
    // 缺前导斜杠 / 混合写法也归一化成 "/v1"，不能生成 "v1/api/*"。
    for (const prefix of ["v1", "v1/", "/v1/"]) {
      expect(workerFirstRoutes(prefix)).toContain("/v1/api/*");
      expect(workerFirstRoutes(prefix)).not.toContain("v1/api/*");
    }
  });

  test("storage 后端选择器生成 import 与 createRuntime 选项", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const code = renderVirtualEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: {
        prefix: "/v1",
        storage: {
          name: "s3",
          runtimes: ["bun", "node"],
          module: "@vultro/storage-s3",
          exportName: "createS3Storage",
          create: () => () => {
            throw new Error("not used");
          },
          options: { bucket: "vultro-play" },
        },
      },
    });

    expect(code).toContain(
      'import { createS3Storage as __vultroStorage } from "@vultro/storage-s3";',
    );
    expect(code).toContain('storage: __vultroStorage({"bucket":"vultro-play"})');
  });

  test("docStore 后端选择器生成 runtime import 与 createRuntime 选项", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);

    const code = renderVirtualEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: {
        docStore: {
          name: "sqlite",
          runtimes: ["cloudflare", "cloud", "bun", "node"],
          module: "@vultro/docstore-sqlite",
          exportName: "sqliteStore",
          create: () => {
            throw new Error("not used");
          },
        },
      },
    });

    expect(code).toContain('import "@vultro/docstore-sqlite/runtime";');
    expect(code).toContain(
      'import { sqliteStore as __vultroDocStore } from "@vultro/docstore-sqlite";',
    );
    expect(code).toContain("docStore: __vultroDocStore({})");
  });

  test("frameworkEntry 生成组合默认导出：prefix 内走运行时，prefix 外走自定义入口", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "src/index.ts",
      "export default { fetch() { return new Response('custom api'); } };\n",
    );

    const code = renderVirtualEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: { prefix: "/v1" },
      frameworkEntry: join(rootDir, "src/index.ts"),
    });

    // 组合入口：导入自定义 framework 文件并按 prefix 拆分路由。
    // 路径与业务模块一致，转成 Vite root 绝对形式（/src/index.ts）。
    expect(code).toContain('import __vultroFramework from "/src/index.ts";');
    expect(code).toContain('const __vultroRoutePrefix = "/v1";');
    expect(code).toContain("runtime.worker.fetch(request");
    expect(code).toContain("handler.call(__vultroFramework, request, env, ctx)");
    // DO 导出不受影响：wrangler 绑定仍然有效。
    expect(code).toContain("export const VultroDO = runtime.VultroDO;");
    // 不再直接导出 runtime.worker，而是组合对象。
    expect(code).not.toContain("export default runtime.worker;");
  });

  test("frameworkEntry 拒绝归一化后为空的 prefix", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "src/index.ts",
      "export default { fetch() { return new Response('custom api'); } };\n",
    );

    // "/" 归一化后是空串：若继续生成，`/api/*` 会因为拼出 "//" 而漏给
    // 自定义入口，这里在生成阶段直接报错。
    for (const prefix of ["/", "///", "", "  "]) {
      expect(() =>
        renderVirtualEntry({
          rootDir,
          convexDir: join(rootDir, "convex"),
          entryOptions: { prefix },
          frameworkEntry: join(rootDir, "src/index.ts"),
        }),
      ).toThrow(/prefix/);
    }

    // 非空前缀的带斜杠写法仍然合法，生成的挂载点会归一化为 "/v1"。
    const code = renderVirtualEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: { prefix: "/v1/" },
      frameworkEntry: join(rootDir, "src/index.ts"),
    });
    expect(code).toContain('const __vultroRoutePrefix = "/v1";');
  });

  test("开发态 id 以 \\0 开头，避免被当成真实文件", () => {
    expect(VIRTUAL_ENTRY_ID).toBe("virtual:vultro/entry");
    expect(RESOLVED_VIRTUAL_ENTRY_ID.startsWith("\0")).toBe(true);
  });
});
