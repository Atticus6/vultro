import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { generate } from "../src/codegen.ts";
import { stabilizePackagePath } from "../src/project.ts";
import {
  cleanupTempProjects,
  createTempProject,
  testOptions,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

afterEach(() => {
  cleanupTempProjects();
});

function writeNestedComponentProject(rootDir: string) {
  writeComponentProject(rootDir);
  writeProjectFile(
    rootDir,
    "components/counter/convex.config.ts",
    `import { defineComponent } from "convex/server";
import notes from "./components/notes/convex.config";
const counter = defineComponent("counter");
counter.use(notes);
export default counter;
`,
  );
  writeProjectFile(
    rootDir,
    "components/counter/components/notes/convex.config.ts",
    `import { defineComponent } from "convex/server";
export default defineComponent("notes");
`,
  );
  writeProjectFile(
    rootDir,
    "components/counter/components/notes/convex/schema.ts",
    `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ notes: defineTable({ body: v.string() }) });
`,
  );
  writeProjectFile(
    rootDir,
    "components/counter/components/notes/convex/notes.ts",
    `import { mutation } from "@vultro/core";
export const add = mutation({ args: {}, handler: async (ctx: any) => ctx.db.insert("notes", { body: "nested" }) });
`,
  );
}

function writeComponentProject(rootDir: string, useOptions = "") {
  writeProjectFile(
    rootDir,
    "convex/convex.config.ts",
    `import { defineApp } from "convex/server";
import counter from "../components/counter/convex.config";
const app = defineApp();
app.use(counter${useOptions});
export default app;
`,
  );
  writeProjectFile(
    rootDir,
    "components/counter/convex.config.ts",
    `import { defineComponent } from "convex/server";
export default defineComponent("counter");
`,
  );
  writeProjectFile(
    rootDir,
    "components/counter/convex/schema.ts",
    `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ items: defineTable({ text: v.string() }) });
`,
  );
  writeProjectFile(
    rootDir,
    "components/counter/convex/counter.ts",
    `import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
export const add = mutation({
  args: { text: v.string() },
  handler: async (ctx: any, args: { text: string }) => ctx.db.insert("items", args),
});
export const list = query({
  args: {},
  handler: async (ctx: any) => ctx.db.query("items").collect(),
});
`,
  );
}

describe("convex.config.ts component discovery", () => {
  test("本地组件 import ../_generated/server 时自动 bootstrap", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "components/counter/convex/admin/users.ts",
      `import { internalQuery } from "../_generated/server";

export const count = internalQuery({ handler: async () => 1 });
`,
    );
    writeProjectFile(
      rootDir,
      "components/counter/convex/admin/tasks.ts",
      `import { internalMutation } from "../_generated/server";

export const run = internalMutation({ handler: async () => 1 });
`,
    );
    writeProjectFile(
      rootDir,
      "components/counter/convex.config.ts",
      `import { defineComponent } from "convex/server";
export default defineComponent("counter");
`,
    );
    writeProjectFile(
      rootDir,
      "convex/convex.config.ts",
      `import { defineApp } from "convex/server";
import counter from "../components/counter/convex.config";
const app = defineApp();
app.use(counter);
export default app;
`,
    );

    await generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" }));

    // 嵌套目录模块的 ../_generated/server 也能拿到 bootstrap。
    expect(
      readFileSync(
        join(rootDir, "components/counter/convex/_generated/server.js"),
        "utf8",
      ),
    ).toContain("@vultro/core");
    expect(
      readFileSync(
        join(rootDir, "components/counter/convex/_generated/api.js"),
        "utf8",
      ),
    ).toContain("componentsGeneric");
  });

  test("生成组件 manifest（隐藏目录），且组件模块不进入 app api", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeComponentProject(rootDir);

    await generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" }));

    const generated = readFileSync(
      join(rootDir, "node_modules/.vultro/components.manifest.json"),
      "utf8",
    );
    expect(generated).toContain('"componentPath": "counter"');
    expect(generated).toContain('"name": "counter"');
    expect(generated).toContain("components/counter/convex/schema");
    expect(generated).toContain("components/counter/convex/counter");

    const api = readFileSync(join(rootDir, "convex/_generated/api.d.ts"), "utf8");
    // 组件不能污染 app 的 ApiFromModules 树；components 类型树是单独导出的。
    expect(api.slice(0, api.indexOf("export declare const components"))).not.toContain(
      '"counter"',
    );
    expect(api).toContain('"counter": {');
    expect(api).toContain('"add": FunctionReference<"mutation", "internal"');

    const apiJs = readFileSync(join(rootDir, "convex/_generated/api.js"), "utf8");
    expect(apiJs).toContain('const toReferencePath = Symbol.for("toReferencePath")');
    expect(apiJs).toContain('"_reference/childComponent/counter/counter/add"');
  });

  test("支持 app.use(component, { name }) 别名", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeComponentProject(rootDir, ', { name: "myCounter" }');

    await generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" }));
    const generated = readFileSync(
      join(rootDir, "node_modules/.vultro/components.manifest.json"),
      "utf8",
    );
    expect(generated).toContain('"componentPath": "myCounter"');
    expect(generated).not.toContain('"componentPath": "counter"');
  });

  test("配置里的 `.use` 没有对应 import 时明确报错", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/convex.config.ts",
      `import { defineApp } from "convex/server";
const app = defineApp();
app.use(missing);
export default app;
`,
    );
    await expect(
      generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" })),
    ).rejects.toThrow("没有找到对应的 import");
  });
});

describe("convex.config.ts nested components", () => {
  test("递归生成 parent.child 的 components 注册", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeNestedComponentProject(rootDir);

    await generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" }));

    const generated = readFileSync(
      join(rootDir, "node_modules/.vultro/components.manifest.json"),
      "utf8",
    );
    expect(generated).toContain('"componentPath": "counter"');
    expect(generated).toContain('"componentPath": "counter/notes"');
    expect(generated).toContain("components/counter/components/notes/convex/schema");
    expect(generated).toContain('"name": "notes"');
    // 嵌套组件的模块同样不能污染 app 的 API 树。
    const api = readFileSync(join(rootDir, "convex/_generated/api.d.ts"), "utf8");
    expect(api.slice(0, api.indexOf("export declare const components"))).not.toContain(
      '"notes"',
    );
    expect(api).toContain('"notes": {');
  });

  test("循环 mount 会报出完整路径", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeComponentProject(rootDir);
    writeProjectFile(
      rootDir,
      "components/counter/convex.config.ts",
      `import { defineComponent } from "convex/server";
import self from "./convex.config";
const counter = defineComponent("counter");
counter.use(self);
export default counter;
`,
    );
    await expect(
      generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" })),
    ).rejects.toThrow("组件循环 mount");
  });
});

describe("convex.config.ts 解析边界", () => {
  test("允许没有 schema 的组件", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/convex.config.ts",
      `import { defineApp } from "convex/server";
import counter from "../components/counter/convex.config";
const app = defineApp();
app.use(counter);
export default app;
`,
    );
    writeProjectFile(
      rootDir,
      "components/counter/convex.config.ts",
      `import { defineComponent } from "convex/server";
export default defineComponent("counter");
`,
    );
    writeProjectFile(
      rootDir,
      "components/counter/convex/items.ts",
      `import { mutation } from "@vultro/core";
export const add = mutation({ args: {}, handler: async (ctx: any) => ctx.db.insert("items", {}) });
`,
    );

    await generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" }));
    const generated = readFileSync(
      join(rootDir, "node_modules/.vultro/components.manifest.json"),
      "utf8",
    );
    expect(generated).toContain('"componentPath": "counter"');
    expect(generated).toContain('"name": "items"');
    expect(generated).not.toContain('"schemaPath"');
  });

  test("顶层 name 不会被嵌套 args.name 覆盖", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeComponentProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/convex.config.ts",
      `import { defineApp } from "convex/server";
import counter from "../components/counter/convex.config";
const app = defineApp();
app.use(counter, { args: { name: "inner" }, name: "outer" });
export default app;
`,
    );

    await generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" }));
    const generated = readFileSync(
      join(rootDir, "node_modules/.vultro/components.manifest.json"),
      "utf8",
    );
    expect(generated).toContain('"componentPath": "outer"');
    expect(generated).not.toContain('"componentPath": "inner"');
  });

  test("注释和字符串里的 // 不会破坏组件扫描", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeComponentProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/convex.config.ts",
      `import { defineApp } from "convex/server";
import counter from "../components/counter/convex.config";
const app = defineApp();
// app.use(ghost, { name: "ghost" });
app.use(counter, { env: { PREFIX: "a//b" } });
export default app;
`,
    );

    await generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" }));
    const generated = readFileSync(
      join(rootDir, "node_modules/.vultro/components.manifest.json"),
      "utf8",
    );
    expect(generated).toContain('"componentPath": "counter"');
    expect(generated).not.toContain('"componentPath": "ghost"');
  });
});

describe("Bun 安装目录路径归一化", () => {
  /**
   * Bun 把依赖放在 `node_modules/.bun/<包名>@<版本>+<哈希>/node_modules/`，
   * `require.resolve` 返回的是这条真实路径。生成文件一旦记录版本 / 哈希，
   * CI 重新安装依赖后 `git diff --exit-code` 就会失败（历史故障）。
   * 这里用一个假的 `.bun` 目录 + 符号链接复现同样的布局。
   */
  function writeBunStylePackage(rootDir: string): {
    stableRoot: string;
    storePath: string;
  } {
    const storeRoot = "node_modules/.bun/fake-component@1.0.0+abc123/node_modules";
    const storePath = join(rootDir, storeRoot, "fake-component");
    writeProjectFile(
      rootDir,
      `${storeRoot}/fake-component/package.json`,
      JSON.stringify(
        {
          name: "fake-component",
          version: "1.0.0",
          type: "module",
          exports: { "./convex.config": "./dist/component/convex.config.js" },
        },
        null,
        2,
      ),
    );
    writeProjectFile(
      rootDir,
      `${storeRoot}/fake-component/dist/component/convex.config.js`,
      `export default defineComponent("fake");\n`,
    );
    writeProjectFile(
      rootDir,
      `${storeRoot}/fake-component/dist/component/schema.js`,
      `export default { tables: {} };\n`,
    );
    writeProjectFile(
      rootDir,
      `${storeRoot}/fake-component/dist/component/fake.js`,
      `export const ping = 1;\n`,
    );

    const stableRoot = join(rootDir, "node_modules/fake-component");
    mkdirSync(join(rootDir, "node_modules"), { recursive: true });
    symlinkSync(
      `./.bun/fake-component@1.0.0+abc123/node_modules/fake-component`,
      stableRoot,
      "dir",
    );
    return { stableRoot, storePath };
  }

  test("把 .bun 真实路径改写成稳定的符号链接路径", () => {
    const rootDir = createTempProject();
    const { stableRoot, storePath } = writeBunStylePackage(rootDir);

    expect(
      stabilizePackagePath(join(storePath, "dist/component/schema.js"), [rootDir]),
    ).toBe(join(stableRoot, "dist/component/schema.js"));

    // 非 .bun 路径原样返回，避免影响普通 npm / 工作区依赖。
    const plain = join(rootDir, "components/counter/convex/schema.ts");
    expect(stabilizePackagePath(plain, [rootDir])).toBe(plain);

    // 找不到符号链接时退回真实路径，保证 codegen 不中断。
    const orphan = join(
      rootDir,
      "node_modules/.bun/orphan@1.0.0+def456/node_modules/orphan/index.js",
    );
    expect(stabilizePackagePath(orphan, [rootDir])).toBe(orphan);
  });

  test("npm 组件的生成路径不包含 Bun 版本哈希", async () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeBunStylePackage(rootDir);
    writeProjectFile(
      rootDir,
      "convex/convex.config.ts",
      `import { defineApp } from "convex/server";
import fake from "fake-component/convex.config";
const app = defineApp();
app.use(fake);
export default app;
`,
    );

    await generate(testOptions(rootDir, { command: "codegen", typecheck: "disable" }));
    const generated = readFileSync(
      join(rootDir, "node_modules/.vultro/components.manifest.json"),
      "utf8",
    );
    expect(generated).toContain("node_modules/fake-component/dist/component/schema");
    expect(generated).not.toContain(".bun");
    expect(generated).not.toContain("+abc123");
  });
});
