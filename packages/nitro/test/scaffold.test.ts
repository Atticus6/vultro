/** 自动创建 Convex 示例项目的回归测试。 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ensureConvexScaffold } from "../src/scaffold.ts";

const TMP_ROOT = join(import.meta.dir, "..", ".tmp");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createRoot(): string {
  const root = join(TMP_ROOT, randomUUID());
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
}

describe("ensureConvexScaffold", () => {
  test("首次创建示例并生成完整文件，完成后跳过", async () => {
    const root = createRoot();
    const first = await ensureConvexScaffold(root);
    expect(first?.files).toEqual(["convex/schema.ts", "convex/todos.ts"]);
    for (const file of [
      "api.d.ts",
      "api.js",
      "dataModel.d.ts",
      "server.d.ts",
      "server.js",
    ]) {
      expect(existsSync(join(root, "convex", "_generated", file))).toBe(true);
    }
    expect(readdirSync(root).some((name) => name.includes("staging"))).toBe(
      false,
    );
    expect(await ensureConvexScaffold(root)).toBeNull();
  });

  test("_generated 不完整时再次补齐", async () => {
    const root = createRoot();
    await ensureConvexScaffold(root);
    rmSync(join(root, "convex", "_generated", "api.d.ts"));
    expect(await ensureConvexScaffold(root)).toBeNull();
    expect(existsSync(join(root, "convex", "_generated", "api.d.ts"))).toBe(
      true,
    );
  });
});
