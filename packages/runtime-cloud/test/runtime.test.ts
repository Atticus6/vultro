import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import {
  bundleCloudWorker,
  resolveWorkerdBinary,
  startWorkerd,
  type WorkerdInstance,
} from "../src/index.ts";

const tempDirs: string[] = [];
const activeServers: WorkerdInstance[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("runtime-cloud workerd", () => {
  test("resolves workerd binary and validates explicit override", () => {
    const bin = resolveWorkerdBinary();
    expect(existsSync(bin)).toBe(true);
    expect(resolveWorkerdBinary(bin)).toBe(bin);
    expect(() => resolveWorkerdBinary("/nonexistent/workerd-bin")).toThrow();
  });

  test("bundles worker + wasm and serves DO SQLite + R2 + Assets with restart persistence", async () => {
    const rootDir = makeTempDir("vultro-cloud-rt-");
    const outDir = join(rootDir, "dist");
    const doDir = join(rootDir, "data/do");
    const blobDir = join(rootDir, "data/blobs");
    const assetsDir = join(rootDir, "assets");
    mkdirSync(doDir, { recursive: true });
    mkdirSync(blobDir, { recursive: true });
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(assetsDir, "index.html"), "<html><body>Cloud OK</body></html>");

    // Minimal valid Wasm module (magic + version) to verify workerd's native wasm module loading.
    writeFileSync(
      join(rootDir, "tiny.wasm"),
      new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );

    const entryFile = join(rootDir, "entry.ts");
    writeFileSync(
      entryFile,
      `
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createRuntime } from "@vultro/runtime-cloud/worker";
import tinyWasm from "./tiny.wasm";

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});

const notes = {
  add: mutation({
    args: { text: v.string() },
    handler: async (ctx, { text }) => {
      if (!(tinyWasm instanceof WebAssembly.Module)) {
        throw new Error("tiny.wasm was not loaded as WebAssembly.Module");
      }
      return await ctx.db.insert("notes", { text });
    },
  }),
  list: query({
    args: {},
    handler: async (ctx) => await ctx.db.query("notes").collect(),
  }),
};

const files = {
  uploadUrl: mutation({
    args: {},
    handler: async (ctx) => await ctx.storage.generateUploadUrl(),
  }),
  getUrl: query({
    args: { id: v.id("_storage") },
    handler: async (ctx, { id }) => await ctx.storage.getUrl(id),
  }),
};

const runtime = createRuntime({
  schema,
  modules: { notes, files },
  prefix: "/v1",
});

export const VultroDO = runtime.VultroDO;
export const VultroSyncDO = runtime.VultroSyncDO;
export default runtime.worker;
`,
    );

    const bundled = await bundleCloudWorker({ rootDir, outDir, entryFile });
    expect(bundled.wasmFiles.length).toBe(1);

    const capnpPath = join(outDir, "workerd.capnp");
    const capnp = {
      name: "test-cloud",
      modules: bundled.modules,
      listenAddress: "127.0.0.1:0",
      doStorageDir: doDir,
      r2Dir: blobDir,
      assets: { dir: assetsDir, runWorkerFirst: ["/v1/*"] },
      vars: { VULTRO_TRUST_LOCALHOST: "true" },
    };

    const server1 = await startWorkerd({ capnpPath, capnp });
    activeServers.push(server1);

    const spaRes = await fetch(`${server1.url}/`);
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("Cloud OK");

    const addNote = makeFunctionReference<"mutation">("notes:add");
    const listNotes = makeFunctionReference<"query">("notes:list");
    const uploadUrlRef = makeFunctionReference<"mutation">("files:uploadUrl");
    const getUrlRef = makeFunctionReference<"query">("files:getUrl");

    const client1 = new ConvexHttpClient(`${server1.url}/v1`, {
      skipConvexDeploymentUrlCheck: true,
      logger: false,
    });
    await client1.mutation(addNote, { text: "hello-workerd" });

    const uploadUrl = (await client1.mutation(uploadUrlRef, {})) as string;
    const upRes = await fetch(new URL(uploadUrl, server1.url), {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "blob-ok",
    });
    expect(upRes.status).toBe(200);
    const { storageId } = (await upRes.json()) as { storageId: string };
    const fileUrl = (await client1.query(getUrlRef, {
      id: storageId,
    })) as string;
    expect(await (await fetch(new URL(fileUrl, server1.url))).text()).toBe("blob-ok");

    // Restart to verify DO SQLite and R2 persistence.
    await server1.stop();
    activeServers.pop();

    const server2 = await startWorkerd({ capnpPath });
    activeServers.push(server2);

    const client2 = new ConvexHttpClient(`${server2.url}/v1`, {
      skipConvexDeploymentUrlCheck: true,
      logger: false,
    });
    const list = (await client2.query(listNotes, {})) as Array<{
      text: string;
    }>;
    expect(list.map((n) => n.text)).toEqual(["hello-workerd"]);
    const fileUrl2 = (await client2.query(getUrlRef, {
      id: storageId,
    })) as string;
    expect(await (await fetch(new URL(fileUrl2, server2.url))).text()).toBe("blob-ok");
  }, 30_000);

  test("bundles virtual entryCode and text assets via Vite", async () => {
    const rootDir = makeTempDir("vultro-cloud-code-");
    const outDir = join(rootDir, "dist");
    writeFileSync(join(rootDir, "banner.txt"), "hello-from-txt");

    const bundled = await bundleCloudWorker({
      rootDir,
      outDir,
      entryCode: `
import banner from "./banner.txt";
export default {
  fetch() {
    return new Response(banner);
  },
};
`,
    });

    const server = await startWorkerd({
      capnpPath: join(outDir, "workerd.capnp"),
      capnp: {
        name: "test-entry-code",
        modules: bundled.modules,
        listenAddress: "127.0.0.1:0",
        doStorageDir: "inMemory",
        r2Dir: false,
      },
    });
    activeServers.push(server);

    const res = await fetch(server.url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello-from-txt");
  }, 30_000);

  test("refuses cleanOutDir when outDir equals or contains protected source directories", async () => {
    const rootDir = makeTempDir("vultro-cloud-guard-");
    const entryFile = join(rootDir, "entry.ts");
    writeFileSync(
      entryFile,
      "export default { fetch() { return new Response('ok'); } };\n",
    );

    await expect(
      bundleCloudWorker({ rootDir, outDir: rootDir, entryFile }),
    ).rejects.toThrow(/outDir/);
    expect(existsSync(entryFile)).toBe(true);

    // Emptying must also be refused when a symlink alias points at the same project directory.
    const aliasParent = makeTempDir("vultro-cloud-alias-");
    const aliasDir = join(aliasParent, "alias-root");
    symlinkSync(rootDir, aliasDir);
    await expect(
      bundleCloudWorker({ rootDir, outDir: aliasDir, entryFile }),
    ).rejects.toThrow(/outDir/);
    expect(existsSync(entryFile)).toBe(true);

    // `..app` lives inside outDir (it is not the parent `..`), so the containment must be
    // detected and emptying refused.
    const nestedApp = join(rootDir, "..app");
    mkdirSync(nestedApp, { recursive: true });
    const nestedEntry = join(nestedApp, "entry.ts");
    writeFileSync(
      nestedEntry,
      "export default { fetch() { return new Response('nested'); } };\n",
    );
    await expect(
      bundleCloudWorker({ rootDir: nestedApp, outDir: rootDir, entryFile: nestedEntry }),
    ).rejects.toThrow(/outDir/);
    expect(existsSync(nestedEntry)).toBe(true);

    // Extreme misconfiguration: outDir equals the entry file itself — must be refused
    // instead of deleting the entry.
    const fileAsOutDir = makeTempDir("vultro-cloud-file-");
    const entryPath = join(fileAsOutDir, "entry.ts");
    writeFileSync(
      entryPath,
      "export default { fetch() { return new Response('file'); } };\n",
    );
    await expect(
      bundleCloudWorker({
        rootDir: fileAsOutDir,
        outDir: entryPath,
        entryFile: entryPath,
      }),
    ).rejects.toThrow(/outDir/);
    expect(existsSync(entryPath)).toBe(true);
  });

  test("concurrent stop() calls share one shutdown and all wait for the process to exit", async () => {
    const rootDir = makeTempDir("vultro-cloud-stop-");
    const outDir = join(rootDir, "dist");
    const bundled = await bundleCloudWorker({
      rootDir,
      outDir,
      entryCode: `export default { fetch() { return new Response("ok"); } };`,
    });
    const server = await startWorkerd({
      capnpPath: join(outDir, "workerd.capnp"),
      capnp: {
        name: "test-concurrent-stop",
        modules: bundled.modules,
        listenAddress: "127.0.0.1:0",
        doStorageDir: "inMemory",
        r2Dir: false,
      },
    });

    // Record the child's real exit time; every stop() must complete at or after it — if one
    // resolved before the process exited, the shutdown was not shared.
    let exitAt: number | undefined;
    const exitRecorded = server.exited.then(() => {
      exitAt = Date.now();
    });
    // Record the completion time of each stop() individually (instead of awaiting them all
    // through Promise.all).
    const stoppedAtList = await Promise.all([
      server.stop().then(() => Date.now()),
      server.stop().then(() => Date.now()),
      server.stop().then(() => Date.now()),
    ]);
    await exitRecorded;
    expect(exitAt).toBeDefined();
    for (const stoppedAt of stoppedAtList) {
      expect(stoppedAt).toBeGreaterThanOrEqual(exitAt!);
    }
    // When the child is ended by SIGTERM / SIGKILL, exited resolves to null (signal exit),
    // so this only asserts "has exited" and does not require a numeric exit code.
    await server.exited;
    // After the shutdown completes, another call must return immediately (idempotent).
    await server.stop();
  }, 30_000);
});
