import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import {
  buildCloudProduction,
  hasInvalidConvexAdminAuth,
  isLocalCloudRequest,
  renderCloudEntry,
  writeCloudEntry,
} from "../src/cloud-dev.ts";
import {
  cleanupTempProjects,
  createTempProject,
  writeProjectFile,
  writeStandardProject,
} from "./helpers.ts";

/** Entry generation tests for `runtime: "cloud"`. */
afterEach(() => {
  cleanupTempProjects();
});

describe("cloud dev", () => {
  test("renderCloudEntry generates the @vultro/runtime-cloud/worker entry", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const code = renderCloudEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
      entryOptions: { prefix: "/v1" },
    });

    expect(code).toContain(
      'import { createRuntime } from "@vultro/runtime-cloud/worker";',
    );
    expect(code).toContain(`from "${join(rootDir, "convex/schema.ts")}"`);
    expect(code).toContain(`from "${join(rootDir, "convex/messages.ts")}"`);
    expect(code).toContain('"messages": __module_0');
    expect(code).toContain('prefix: "/v1"');
    expect(code).toContain("export const VultroDO = runtime.VultroDO;");
    expect(code).toContain("export const VultroSyncDO = runtime.VultroSyncDO;");
    expect(code).toContain("export default runtime.worker;");
  });

  test("writeCloudEntry writes to node_modules/.vultro/cloud-entry.ts", () => {
    const rootDir = createTempProject();
    writeStandardProject(rootDir);
    writeProjectFile(
      rootDir,
      "convex/_generated/components.ts",
      "export const components = {};\n",
    );

    const entryPath = writeCloudEntry({
      rootDir,
      convexDir: join(rootDir, "convex"),
    });

    expect(entryPath).toBe(join(rootDir, "node_modules/.vultro/cloud-entry.ts"));
    expect(existsSync(entryPath)).toBe(true);
    expect(readFileSync(entryPath, "utf8")).toContain("VultroSyncDO");
  });

  test("buildCloudProduction emits only dist/server/index.js, with no workerd.capnp or start.mjs", async () => {
    const rootDir = createTempProject();
    writeProjectFile(
      rootDir,
      "worker-entry.ts",
      'export default { fetch() { return new Response("ok"); } };\n',
    );

    await buildCloudProduction({
      rootDir,
      entryFile: join(rootDir, "worker-entry.ts"),
      logLevel: "silent",
    });

    const outDir = join(rootDir, "dist/server");
    expect(existsSync(join(outDir, "index.js"))).toBe(true);
    expect(existsSync(join(outDir, "workerd.capnp"))).toBe(false);
    expect(existsSync(join(outDir, "start.mjs"))).toBe(false);
  });

  test("isLocalCloudRequest only lets through genuine loopback requests without forwarding headers", () => {
    const fakeReq = (
      remoteAddress: string,
      headers: Record<string, string> = {},
    ): IncomingMessage =>
      ({
        headers,
        socket: { remoteAddress },
      }) as unknown as IncomingMessage;

    expect(isLocalCloudRequest(fakeReq("127.0.0.1", { host: "example.com" }))).toBe(true);
    expect(isLocalCloudRequest(fakeReq("::ffff:127.0.0.1"))).toBe(true);
    expect(isLocalCloudRequest(fakeReq("::1"))).toBe(true);
    expect(
      isLocalCloudRequest(
        fakeReq("127.0.0.1", { host: "localhost", "x-forwarded-for": "1.2.3.4" }),
      ),
    ).toBe(false);
    expect(isLocalCloudRequest(fakeReq("10.0.0.5", { host: "localhost" }))).toBe(false);
  });

  test("hasInvalidConvexAdminAuth matches exactly with a token configured and never judges without one", () => {
    const fakeReq = (headers: Record<string, string>): IncomingMessage =>
      ({ headers, socket: { remoteAddress: "10.0.0.5" } }) as unknown as IncomingMessage;

    // No token configured: it does not participate, keeping the pure local-development
    // fallback semantics.
    expect(
      hasInvalidConvexAdminAuth(fakeReq({ authorization: "Convex whatever" }), undefined),
    ).toBe(false);

    // With a token configured: correct credentials pass, wrong / malformed ones are
    // all invalid; a missing Authorization header returns false and is left to the
    // next layer, `!hasConvexAdminAuth`, to reject.
    expect(
      hasInvalidConvexAdminAuth(
        fakeReq({ authorization: "Convex secret-1" }),
        "secret-1",
      ),
    ).toBe(false);
    expect(
      hasInvalidConvexAdminAuth(fakeReq({ authorization: "Convex invalid" }), "secret-1"),
    ).toBe(true);
    expect(hasInvalidConvexAdminAuth(fakeReq({}), "secret-1")).toBe(false);
    expect(
      hasInvalidConvexAdminAuth(
        fakeReq({ authorization: "Bearer secret-1" }),
        "secret-1",
      ),
    ).toBe(true);
  });
});
