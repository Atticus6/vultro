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

/** `runtime: "cloud"` 的入口生成测试。 */
afterEach(() => {
  cleanupTempProjects();
});

describe("cloud dev", () => {
  test("renderCloudEntry 生成 @vultro/runtime-cloud/worker 入口", () => {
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

  test("writeCloudEntry 写到 node_modules/.vultro/cloud-entry.ts", () => {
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

  test("buildCloudProduction 只输出 dist/server/index.js，不生成 workerd.capnp 或 start.mjs", async () => {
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

  test("isLocalCloudRequest 仅放行真实回环且不带转发头的请求", () => {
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

  test("hasInvalidConvexAdminAuth 配置 token 时精确匹配，未配置时不判定", () => {
    const fakeReq = (headers: Record<string, string>): IncomingMessage =>
      ({ headers, socket: { remoteAddress: "10.0.0.5" } }) as unknown as IncomingMessage;

    // 未配置 token：不参与判定，维持纯本地开发的兜底语义。
    expect(
      hasInvalidConvexAdminAuth(fakeReq({ authorization: "Convex whatever" }), undefined),
    ).toBe(false);

    // 配置了 token：正确凭据放行，错误 / 语法异常凭据都视为无效；
    // 缺失 Authorization 头返回 false，交给下一层 `!hasConvexAdminAuth` 拒绝。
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
