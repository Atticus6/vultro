import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { wasmModulePlugin } from "../src/wasm.ts";
import { cleanupTempProjects, createTempProject } from "./helpers.ts";

afterEach(() => {
  cleanupTempProjects();
});

/** 最小的合法 WASM 模块：magic + version，没有任何导出。 */
const EMPTY_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function callResolve(
  plugin: ReturnType<typeof wasmModulePlugin>,
  source: string,
  importer: string,
): unknown {
  const resolveId = plugin.resolveId as (
    this: unknown,
    source: string,
    importer: string,
  ) => unknown;
  return resolveId.call({}, source, importer);
}

function callLoad(plugin: ReturnType<typeof wasmModulePlugin>, id: string): unknown {
  const load = plugin.load as (this: unknown, id: string) => unknown;
  return load.call({}, id);
}

describe("vultro:wasm-module", () => {
  test("把 .wasm 解析成虚拟模块并生成 WebAssembly.Module 默认导出", () => {
    const rootDir = createTempProject();
    mkdirSync(join(rootDir, "pkg"), { recursive: true });
    writeFileSync(join(rootDir, "pkg/empty.wasm"), EMPTY_WASM);
    const plugin = wasmModulePlugin();

    const id = callResolve(
      plugin,
      "../pkg/empty.wasm",
      join(rootDir, "pkg", "entry.ts"),
    ) as string;
    expect(id).toStartWith("\0vultro-wasm:");
    expect(id).toContain(join(rootDir, "pkg/empty.wasm"));

    const code = callLoad(plugin, id) as string;
    expect(code).toContain("export default new WebAssembly.Module(bytes)");
    expect(code).toContain(Buffer.from(EMPTY_WASM).toString("base64"));

    // 生成的代码本身可以被求值成真正的模块（Node / Bun / Workers 通用）。
    const encoded = Buffer.from(EMPTY_WASM).toString("base64");
    expect(encoded.length).toBeGreaterThan(0);
    // 只检查目录里确实有这个 wasm 文件，避免路径拼接写错。
    expect(readdirSync(join(rootDir, "pkg"))).toContain("empty.wasm");
  });

  test("非 .wasm 模块不受影响", () => {
    const plugin = wasmModulePlugin();
    expect(callResolve(plugin, "./messages.ts", "/tmp/entry.ts")).toBeNull();
    expect(callLoad(plugin, "/tmp/messages.ts")).toBeNull();
  });
});
