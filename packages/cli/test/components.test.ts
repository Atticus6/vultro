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
  test("a local component importing ../_generated/server bootstraps automatically", async () => {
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

    // A nested module's ../_generated/server also gets bootstrapped.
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

  test("generates the component manifest (hidden dir) and keeps component modules out of app api", async () => {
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
    // Components must not pollute the app's ApiFromModules tree; the components
    // type tree is exported separately.
    expect(api.slice(0, api.indexOf("export declare const components"))).not.toContain(
      '"counter"',
    );
    expect(api).toContain('"counter": {');
    expect(api).toContain('"add": FunctionReference<"mutation", "internal"');

    const apiJs = readFileSync(join(rootDir, "convex/_generated/api.js"), "utf8");
    expect(apiJs).toContain('const toReferencePath = Symbol.for("toReferencePath")');
    expect(apiJs).toContain('"_reference/childComponent/counter/counter/add"');
  });

  test("supports the app.use(component, { name }) alias", async () => {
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

  test("reports a clear error when a config `.use` has no matching import", async () => {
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
  test("recursively generates parent.child component registrations", async () => {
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
    // Nested component modules must not pollute the app's API tree either.
    const api = readFileSync(join(rootDir, "convex/_generated/api.d.ts"), "utf8");
    expect(api.slice(0, api.indexOf("export declare const components"))).not.toContain(
      '"notes"',
    );
    expect(api).toContain('"notes": {');
  });

  test("a circular mount reports the full path", async () => {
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

describe("convex.config.ts parsing edge cases", () => {
  test("allows a component without a schema", async () => {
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

  test("a top-level name is not overridden by a nested args.name", async () => {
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

  test("// inside comments and strings does not break component scanning", async () => {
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

describe("Bun install path normalization", () => {
  /**
   * Bun stores dependencies under
   * `node_modules/.bun/<pkg>@<version>+<hash>/node_modules/` and
   * `require.resolve` returns that real path. Once a generated file records a
   * version / hash, reinstalling dependencies on CI makes
   * `git diff --exit-code` fail (a past incident). A fake `.bun` directory plus
   * a symlink reproduces the same layout here.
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

  test("rewrites a real .bun path into the stable symlink path", () => {
    const rootDir = createTempProject();
    const { stableRoot, storePath } = writeBunStylePackage(rootDir);

    expect(
      stabilizePackagePath(join(storePath, "dist/component/schema.js"), [rootDir]),
    ).toBe(join(stableRoot, "dist/component/schema.js"));

    // Non-.bun paths are returned unchanged so normal npm / workspace deps are untouched.
    const plain = join(rootDir, "components/counter/convex/schema.ts");
    expect(stabilizePackagePath(plain, [rootDir])).toBe(plain);

    // When no symlink is found the real path is returned so codegen keeps working.
    const orphan = join(
      rootDir,
      "node_modules/.bun/orphan@1.0.0+def456/node_modules/orphan/index.js",
    );
    expect(stabilizePackagePath(orphan, [rootDir])).toBe(orphan);
  });

  test("npm component paths in generated output carry no Bun version hash", async () => {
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
