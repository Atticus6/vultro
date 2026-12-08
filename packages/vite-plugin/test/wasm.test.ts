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

/** Smallest valid WASM module: magic + version, no exports at all. */
const EMPTY_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

describe("vultro:wasm-module", () => {
  test("resolves .wasm into a virtual module with a WebAssembly.Module default export", async () => {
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

  test("a bare package wasm import goes to Vite's resolver instead of being glued to the importer directory", async () => {
    const rootDir = createTempProject();
    const expected = join(rootDir, "node_modules", "pkg", "empty.wasm");
    const id = await resolveWasmModuleId(
      "pkg/empty.wasm",
      join(rootDir, "src", "entry.ts"),
      async () => ({ id: expected }),
    );
    expect(id).toBe(`\0vultro-wasm:${expected}`);

    // When the resolver finds nothing it returns null, never an invalid virtual id.
    expect(
      await resolveWasmModuleId("missing/empty.wasm", "/tmp/entry.ts", async () => null),
    ).toBeNull();
  });

  test("the app's own relative wasm imports are converted too (default = WebAssembly.Module)", async () => {
    expect(await resolveWasmModuleId("./add.wasm", "/tmp/src/entry.ts")).toBe(
      "\0vultro-wasm:/tmp/src/add.wasm",
    );
  });

  test("non-.wasm modules are unaffected", async () => {
    expect(await resolveWasmModuleId("./messages.ts", "/tmp/entry.ts")).toBeNull();
    expect(loadWasmModuleCode("/tmp/messages.ts")).toBeNull();
    expect(wasmModulePlugin().name).toBe("vultro:wasm-module");
  });
});
