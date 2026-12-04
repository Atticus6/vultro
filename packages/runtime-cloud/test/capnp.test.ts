import { describe, expect, test } from "bun:test";
import { escapeCapnpText, renderWorkerdCapnp } from "../src/capnp.ts";

describe("capnp config", () => {
  test("escapes strings safely", () => {
    expect(escapeCapnpText('a"b\\c\nd\te')).toBe('a\\"b\\\\c\\nd\\te');
  });

  test("renders minimal workerd.capnp with DO SQLite, R2, and Assets", () => {
    const capnp = renderWorkerdCapnp({
      name: "demo",
      modules: [
        { name: "worker.mjs", type: "esModule", embedPath: "./worker.mjs" },
        { name: "hash.wasm", type: "wasm", embedPath: "./hash.wasm" },
      ],
      listenAddress: "127.0.0.1:8790",
      doStorageDir: "/tmp/demo/do",
      r2Dir: "/tmp/demo/blobs",
      assets: { dir: "/tmp/demo/client", runWorkerFirst: ["/v1/*"] },
      vars: { VULTRO_TRUST_LOCALHOST: "true" },
      fromEnvironment: ["VULTRO_ADMIN_TOKEN"],
    });

    expect(capnp).toContain('esModule = embed "./worker.mjs"');
    expect(capnp).toContain('wasm = embed "./hash.wasm"');
    expect(capnp).toContain('className = "VultroDO"');
    expect(capnp).toContain("enableSql = true");
    expect(capnp).toContain('durableObjectStorage = (localDisk = "do-storage")');
    expect(capnp).toContain('bundled = "/workerd/r2.js"');
    expect(capnp).toContain("VULTRO_TRUST_LOCALHOST");
    expect(capnp).toContain('fromEnvironment = "VULTRO_ADMIN_TOKEN"');
    expect(capnp).toContain('service = "assets"');
  });

  test("supports in-memory DO and disabled R2", () => {
    const capnp = renderWorkerdCapnp({
      modules: [{ name: "worker.mjs", type: "esModule", embedPath: "./worker.mjs" }],
      doStorageDir: "inMemory",
      r2Dir: false,
    });
    expect(capnp).toContain("durableObjectStorage = (inMemory = void)");
    expect(capnp).not.toContain("/workerd/r2.js");
    expect(capnp).toContain('service = "main"');
  });

  test("rejects empty modules", () => {
    expect(() => renderWorkerdCapnp({ modules: [] })).toThrow();
  });
});
