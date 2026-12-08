import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VIRTUAL_ENTRY_ID,
  defineConfig,
  type VultroConfig,
  readVultroConfigMetadata,
  resolveVultroConfig,
  VULTRO_CONFIG_METADATA_KEY,
} from "../src/config.ts";

/**
 * `defineConfig` is build-time configuration: it starts no Worker and loads no user
 * modules, it only translates "options -> runtime config". System temp directories are
 * therefore enough for the tests.
 */

const created: string[] = [];

function createTempRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), "vultro-config-"));
  created.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("vultro defineConfig", () => {
  test("defineConfig is the identity function and the resolver fills in defaults", () => {
    const input = { convexDir: "convex" };
    expect(defineConfig(input)).toBe(input);
    expect(resolveVultroConfig({ runtime: "bun" }).runtime).toBe("bun");
    // When runtime is omitted it defaults to node; cloudflare.worker is not needed.
    const defaults = resolveVultroConfig({});
    expect(defaults.runtime).toBe("node");
    expect(defaults.node).toEqual({
      port: 3000,
      hostname: "0.0.0.0",
      dataDir: join(process.cwd(), ".vultro"),
    });
  });

  test("the cloudflare runtime generates wrangler config and injects DO / D1 / R2 / sync bindings", () => {
    const root = createTempRoot();

    const config = resolveVultroConfig({
      root,
      runtime: "cloudflare",
      prefix: "/v1",
      cloudflare: {
        accountId: "account-123",
        worker: {
          name: "play",
          compatibilityDate: "2026-11-23",
          assets: {
            not_found_handling: "single-page-application",
            run_worker_first: ["/v1/api/*"],
          },
          placement: { mode: "smart" },
        },
        d1: { name: "vultro-play" },
        r2: { name: "vultro-play-storage" },
        sync: { shards: 4, regions: "enam,weur,apac,eeur" },
      },
    });

    expect(config.runtime).toBe("cloudflare");
    // The Bun branch is not resolved.
    expect(config.bun).toBeUndefined();
    const wrangler = config.wrangler!;

    // The entry is a virtual module injected at Vite compile time and never written to disk.
    expect(wrangler.account_id).toBe("account-123");
    expect(wrangler.main).toBe(VIRTUAL_ENTRY_ID);
    expect(wrangler.compatibility_date).toBe("2026-11-23");
    expect(wrangler.compatibility_flags).toEqual(["nodejs_compat"]);
    expect(wrangler.assets).toEqual({
      not_found_handling: "single-page-application",
      run_worker_first: ["/v1/api/*"],
    });
    expect(wrangler.placement).toEqual({ mode: "smart" });

    // DO exports + migrations are declared automatically.
    expect(wrangler.durable_objects).toEqual({
      bindings: [
        { name: "VULTRO_DO", class_name: "VultroDO" },
        { name: "VULTRO_SYNC_DO", class_name: "VultroSyncDO" },
      ],
    });
    expect(wrangler.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["VultroDO", "VultroSyncDO"] },
    ]);

    // D1 / R2 / sync bindings are injected automatically.
    expect(wrangler.d1_databases).toEqual([
      {
        binding: "VULTRO_D1",
        database_name: "vultro-play",
        database_id: "replace-with-database-id",
      },
    ]);
    expect(wrangler.r2_buckets).toEqual([
      { binding: "VULTRO_R2", bucket_name: "vultro-play-storage" },
    ]);
    expect(wrangler.vars).toMatchObject({
      VULTRO_D1_SHARD_COUNT: "0",
      VULTRO_SYNC_SHARDS: "4",
      VULTRO_SYNC_REGIONS: "enam,weur,apac,eeur",
    });

    // defineConfig writes no files; the wrangler config is injected by the plugin at build time.
    expect(existsSync(join(root, "wrangler.jsonc"))).toBe(false);

    // The metadata is non-enumerable but readable by the Vite plugin.
    expect(Object.keys(config)).toContain("wrangler");
    const metadata = readVultroConfigMetadata(config);
    expect(metadata).toMatchObject({
      rootDir: root,
      convexDir: join(root, "convex"),
      runtime: "cloudflare",
      entryPath: VIRTUAL_ENTRY_ID,
      entryOptions: { prefix: "/v1", docstore: "sqlite" },
      generatedEntry: true,
    });
    expect(
      (config as unknown as Record<string, unknown>)[VULTRO_CONFIG_METADATA_KEY],
    ).toBe(metadata);

    // No entry file is added under `_generated/`, keeping the standard Convex layout.
    expect(existsSync(join(root, "convex/_generated/worker.ts"))).toBe(false);
  });

  test("the bun runtime resolves only bun config and generates no wrangler config", () => {
    const root = createTempRoot();

    const config = resolveVultroConfig({
      root,
      runtime: "bun",
      prefix: "/v1",
      bun: { port: 4000, hostname: "127.0.0.1", dataDir: "data" },
      cloudflare: {
        // Even with a cloudflare section present, it is not resolved when runtime is not cloudflare.
        worker: { name: "play", compatibilityDate: "2026-11-23" },
      },
    });

    expect(config.runtime).toBe("bun");
    expect(config.wrangler).toBeUndefined();
    expect(config.bun).toEqual({
      port: 4000,
      hostname: "127.0.0.1",
      dataDir: join(root, "data"),
    });
    expect(readVultroConfigMetadata(config)).toMatchObject({
      runtime: "bun",
      convexDir: join(root, "convex"),
    });
  });

  test("the node runtime resolves node config and generates no wrangler config", () => {
    const root = createTempRoot();

    const config = resolveVultroConfig({
      root,
      runtime: "node",
      node: { port: 5000, dataDir: "data" },
    });

    expect(config.runtime).toBe("node");
    expect(config.wrangler).toBeUndefined();
    expect(config.bun).toBeUndefined();
    expect(config.node).toEqual({
      port: 5000,
      hostname: "0.0.0.0",
      dataDir: join(root, "data"),
    });
    expect(readVultroConfigMetadata(config)).toMatchObject({ runtime: "node" });
  });

  test("the bun runtime uses the default port / listen address / data directory", () => {
    const root = createTempRoot();

    const config = resolveVultroConfig({ root, runtime: "bun" });

    expect(config.bun).toEqual({
      port: 3000,
      hostname: "0.0.0.0",
      dataDir: join(root, ".vultro"),
    });
  });

  test("the cloudflare runtime throws when the cloudflare section is missing", () => {
    const root = createTempRoot();
    expect(() => resolveVultroConfig({ root, runtime: "cloudflare" })).toThrow(
      /cloudflare\.worker/,
    );
  });

  test("docstore d1 / sharded requires d1 (types + runtime)", () => {
    const root = createTempRoot();

    // Type level: docstore: "d1" does not compile without d1.
    const invalid: VultroConfig = {
      root,
      runtime: "cloudflare",
      // @ts-expect-error docstore: "d1" requires cloudflare.d1 as well
      cloudflare: {
        worker: { name: "play", compatibilityDate: "2026-11-23" },
        docstore: "d1",
      },
    };
    void invalid;

    // The runtime level rejects it too (JS users bypassing the types).
    expect(() =>
      resolveVultroConfig({
        root,
        runtime: "cloudflare",
        cloudflare: {
          worker: { name: "play", compatibilityDate: "2026-11-23" },
          docstore: "d1",
        },
      } as unknown as VultroConfig),
    ).toThrow(/requires cloudflare\.d1/);
  });

  test("sharded D1 generates multiple shard bindings and a shard count", () => {
    const root = createTempRoot();

    const config = resolveVultroConfig({
      root,
      runtime: "cloudflare",
      cloudflare: {
        worker: { name: "sharded", compatibilityDate: "2026-11-23" },
        d1: { name: "db", shards: 2, shardNames: ["left", "right"] },
      },
    });

    expect(config.wrangler?.d1_databases).toEqual([
      {
        binding: "VULTRO_D1_0",
        database_name: "left",
        database_id: "replace-with-database-id",
      },
      {
        binding: "VULTRO_D1_1",
        database_name: "right",
        database_id: "replace-with-database-id",
      },
    ]);
    expect(config.wrangler?.vars?.VULTRO_D1_SHARD_COUNT).toBe("2");
  });

  test("env is written to vars as plain text and vectorize is declared separately", () => {
    const root = createTempRoot();

    const config = resolveVultroConfig({
      root,
      runtime: "cloudflare",
      cloudflare: {
        worker: { name: "play", compatibilityDate: "2026-11-23" },
        env: { FEATURE_FLAG: "on", RETRY_COUNT: 3 },
        vectorize: { index: "my-index" },
      },
    });

    expect(config.wrangler?.vars).toMatchObject({
      FEATURE_FLAG: "on",
      RETRY_COUNT: "3",
    });
    expect(config.wrangler?.vectorize).toEqual([
      { binding: "VULTRO_VECTORIZE", index_name: "my-index" },
    ]);
  });

  test("a string entry uses the custom entry point", () => {
    const root = createTempRoot();

    const config = resolveVultroConfig({
      root,
      runtime: "cloudflare",
      entry: "./src/custom-entry.ts",
      cloudflare: {
        worker: { name: "play", compatibilityDate: "2026-11-23" },
      },
    });

    expect(config.wrangler?.main).toBe("./src/custom-entry.ts");
    expect(readVultroConfigMetadata(config)).toMatchObject({
      entryPath: join(root, "src/custom-entry.ts"),
      entryOptions: undefined,
      generatedEntry: false,
    });
  });

  test("frameworkEntry requires a prefix and is written into the metadata", () => {
    const root = createTempRoot();

    // A missing prefix throws: the framework needs it to draw the routing boundary between
    // Vultro and the custom entry.
    expect(() =>
      resolveVultroConfig({
        root,
        runtime: "cloudflare",
        cloudflare: {
          frameworkEntry: "src/index.ts",
          worker: { name: "play", compatibilityDate: "2026-11-23" },
        },
      }),
    ).toThrow(/frameworkEntry/);

    // "/" and whitespace normalize to an empty prefix, the generated dispatcher would then
    // build "//" and every Vultro /api/* route would fall through to the custom entry, so it
    // must be rejected based on the normalized result.
    for (const prefix of ["/", "///", "  "]) {
      expect(() =>
        resolveVultroConfig({
          root,
          runtime: "cloudflare",
          prefix,
          cloudflare: {
            frameworkEntry: "src/index.ts",
            worker: { name: "play", compatibilityDate: "2026-11-23" },
          },
        }),
      ).toThrow(/frameworkEntry/);
    }

    // A conflict with the top-level entry also throws: both affect the Worker main entry.
    expect(() =>
      resolveVultroConfig({
        root,
        runtime: "cloudflare",
        prefix: "/v1",
        entry: "./src/other.ts",
        cloudflare: {
          frameworkEntry: "src/index.ts",
          worker: { name: "play", compatibilityDate: "2026-11-23" },
        },
      }),
    ).toThrow(/entry/);

    // Normal config: the metadata carries an absolute path and the entry options include prefix.
    const config = resolveVultroConfig({
      root,
      runtime: "cloudflare",
      prefix: "/v1",
      cloudflare: {
        frameworkEntry: "src/index.ts",
        worker: { name: "play", compatibilityDate: "2026-11-23" },
      },
    });
    expect(readVultroConfigMetadata(config)).toMatchObject({
      frameworkEntry: join(root, "src/index.ts"),
      entryOptions: { prefix: "/v1" },
      generatedEntry: true,
    });

    // Non-canonical prefixes normalize to "/v1" during resolution: downstream wrangler
    // routes / generated entries only handle that single form, so "v1/" cannot produce a
    // route without a leading slash.
    for (const prefix of ["v1", "v1/", "/v1/"]) {
      const normalized = resolveVultroConfig({
        root,
        runtime: "cloudflare",
        prefix,
        cloudflare: {
          frameworkEntry: "src/index.ts",
          worker: { name: "play", compatibilityDate: "2026-11-23" },
        },
      });
      expect(readVultroConfigMetadata(normalized)).toMatchObject({
        entryOptions: { prefix: "/v1" },
      });
    }
  });

  test("docstore: mysql only declares the secret variable name", () => {
    const root = createTempRoot();

    const config = resolveVultroConfig({
      root,
      runtime: "cloudflare",
      cloudflare: {
        worker: { name: "play", compatibilityDate: "2026-11-23" },
        docstore: "mysql",
        mysql: { urlVar: "VULTRO_MYSQL_URL" },
      },
    });

    expect(config.wrangler?.vars).toMatchObject({
      VULTRO_DOCSTORE: "mysql",
      VULTRO_MYSQL_URL_VAR: "VULTRO_MYSQL_URL",
    });
    expect(readVultroConfigMetadata(config)?.entryOptions).toMatchObject({
      docstore: "mysql",
    });
  });

  test("an external docstore without its config throws", () => {
    const root = createTempRoot();
    const worker = { name: "play", compatibilityDate: "2026-11-23" };

    expect(() =>
      resolveVultroConfig({
        root,
        runtime: "cloudflare",
        cloudflare: { worker, docstore: "mysql" },
      } as unknown as VultroConfig),
    ).toThrow(/requires cloudflare\.mysql/);
  });

  test("storage / docStore backend selectors normalize into entry options", () => {
    const root = createTempRoot();
    const config = resolveVultroConfig({
      root,
      runtime: "cloudflare",
      prefix: "/v1",
      cloudflare: {
        storage: {
          name: "r2",
          runtimes: ["cloudflare", "cloud"],
          module: "@vultro/storage-r2",
          exportName: "createR2Storage",
          create: () => () => {
            throw new Error("not used");
          },
        },
        docStore: {
          name: "sqlite",
          runtimes: ["cloudflare", "cloud", "bun", "node"],
          module: "../../docstore-sqlite/src/index.ts",
          exportName: "sqliteStore",
          create: () => {
            throw new Error("not used");
          },
        },
        worker: { name: "play", compatibilityDate: "2026-11-23" },
      },
    });

    expect(readVultroConfigMetadata(config)).toMatchObject({
      entryOptions: {
        prefix: "/v1",
        docstore: "sqlite",
        storage: {
          name: "r2",
          runtimes: ["cloudflare", "cloud"],
          module: "@vultro/storage-r2",
          exportName: "createR2Storage",
          create: () => () => {
            throw new Error("not used");
          },
        },
      },
    });
  });

  test("docStore and docstore cannot be set together", () => {
    const root = createTempRoot();
    expect(() =>
      resolveVultroConfig({
        root,
        runtime: "cloudflare",
        cloudflare: {
          docstore: "sqlite",
          docStore: {
            name: "sqlite",
            runtimes: ["cloudflare", "cloud", "bun", "node"],
            module: "../../docstore-sqlite/src/index.ts",
            exportName: "sqliteStore",
            create: () => {
              throw new Error("not used");
            },
          },
          worker: { name: "play", compatibilityDate: "2026-11-23" },
        },
      }),
    ).toThrow(/cannot be set together/);
  });

  test("Cloudflare rejects local file storage", () => {
    const root = createTempRoot();
    expect(() =>
      resolveVultroConfig({
        root,
        runtime: "cloudflare",
        cloudflare: {
          storage: {
            name: "local",
            runtimes: ["bun", "node"],
            module: "@vultro/storage-local",
            exportName: "createLocalStorage",
            create: () => () => {
              throw new Error("not used");
            },
          },
          worker: { name: "play", compatibilityDate: "2026-11-23" },
        },
      }),
    ).toThrow(/does not support runtime "cloudflare"/);
  });

  test("Cloudflare rejects S3 file storage that is only available to Bun / Node", () => {
    const root = createTempRoot();
    expect(() =>
      resolveVultroConfig({
        root,
        runtime: "cloudflare",
        cloudflare: {
          storage: {
            name: "s3",
            runtimes: ["bun", "node"],
            module: "@vultro/storage-s3",
            exportName: "createS3Storage",
            create: () => () => {
              throw new Error("not used");
            },
          },
          worker: { name: "play", compatibilityDate: "2026-11-23" },
        },
      }),
    ).toThrow(/available runtimes: bun, node/);
  });
});
