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

  test("filters nodejs_compat flags when compatibilityDate >= 2026-08-04", () => {
    const capnp = renderWorkerdCapnp({
      modules: [{ name: "worker.mjs", type: "esModule", embedPath: "./worker.mjs" }],
      compatibilityDate: "2026-11-29",
      compatibilityFlags: ["nodejs_compat", "nodejs_compat_v2", "custom_flag"],
    });
    expect(capnp).not.toContain("nodejs_compat");
    expect(capnp).toContain('"custom_flag"');

    const legacy = renderWorkerdCapnp({
      modules: [{ name: "worker.mjs", type: "esModule", embedPath: "./worker.mjs" }],
      compatibilityDate: "2026-07-01",
    });
    expect(legacy).toContain('"nodejs_compat"');
  });

  test("rejects reserved VULTRO_* binding names in vars and fromEnvironment", () => {
    expect(() =>
      renderWorkerdCapnp({
        modules: [{ name: "worker.mjs", type: "esModule", embedPath: "./worker.mjs" }],
        vars: { VULTRO_DO: "override" },
      }),
    ).toThrow(/VULTRO_DO/);

    expect(() =>
      renderWorkerdCapnp({
        modules: [{ name: "worker.mjs", type: "esModule", embedPath: "./worker.mjs" }],
        r2Dir: "/tmp/r2",
        fromEnvironment: ["VULTRO_R2"],
      }),
    ).toThrow(/VULTRO_R2/);
  });
});
