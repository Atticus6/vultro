import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadWasmModuleCode,
  resolveWasmModuleId,
  wasmModulePlugin,
} from "../src/wasm.ts";
import { cleanupTempProjects, createTempProject } from "./helpers.ts";

afterEach(() => {
  cleanupTempProjects();
});

/** 最小的合法 WASM 模块：magic + version，没有任何导出。 */
const EMPTY_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

describe("vultro:wasm-module", () => {
  test("把 .wasm 解析成虚拟模块并生成 WebAssembly.Module 默认导出", async () => {
    const rootDir = createTempProject();
    const pkgDir = join(rootDir, "node_modules", "pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "empty.wasm"), EMPTY_WASM);

    const id = await resolveWasmModuleId("./empty.wasm", join(pkgDir, "entry.ts"));
    expect(id).toStartWith("\0vultro-wasm:");
    expect(id).toContain(join(pkgDir, "empty.wasm"));

    const code = loadWasmModuleCode(id!);
    expect(code).toContain("export default new WebAssembly.Module(bytes)");
    expect(code).toContain(Buffer.from(EMPTY_WASM).toString("base64"));
    expect(readdirSync(pkgDir)).toContain("empty.wasm");
  });

  test("裸包 wasm 导入交给 Vite 解析器，不按 importer 目录瞎拼", async () => {
    const rootDir = createTempProject();
    const expected = join(rootDir, "node_modules", "pkg", "empty.wasm");
    const id = await resolveWasmModuleId(
      "pkg/empty.wasm",
      join(rootDir, "src", "entry.ts"),
      async () => ({ id: expected }),
    );
    expect(id).toBe(`\0vultro-wasm:${expected}`);

    // 解析器找不到时返回 null，不生成无效的虚拟 id。
    expect(
      await resolveWasmModuleId("missing/empty.wasm", "/tmp/entry.ts", async () => null),
    ).toBeNull();
  });

  test("应用自己的相对 wasm 导入同样被转换（default = WebAssembly.Module）", async () => {
    expect(await resolveWasmModuleId("./add.wasm", "/tmp/src/entry.ts")).toBe(
      "\0vultro-wasm:/tmp/src/add.wasm",
    );
  });

  test("非 .wasm 模块不受影响", async () => {
    expect(await resolveWasmModuleId("./messages.ts", "/tmp/entry.ts")).toBeNull();
    expect(loadWasmModuleCode("/tmp/messages.ts")).toBeNull();
    expect(wasmModulePlugin().name).toBe("vultro:wasm-module");
  });
});
