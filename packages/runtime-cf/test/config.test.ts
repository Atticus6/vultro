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
 * `defineConfig` 是构建期配置：不启动 Worker、不加载用户模块，只做
 * 「选项 → 运行时配置」的翻译。因此测试用系统临时目录即可。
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
  test("defineConfig 是恒等函数，默认运行时在 resolver 里补全", () => {
    const input = { convexDir: "convex" };
    expect(defineConfig(input)).toBe(input);
    expect(resolveVultroConfig({ runtime: "bun" }).runtime).toBe("bun");
    // 省略 runtime 时默认 node，不需要 cloudflare.worker。
    const defaults = resolveVultroConfig({});
    expect(defaults.runtime).toBe("node");
    expect(defaults.node).toEqual({
      port: 3000,
      hostname: "0.0.0.0",
      dataDir: join(process.cwd(), ".vultro"),
    });
  });

  test("cloudflare 运行时生成 wrangler 配置并注入 DO / D1 / R2 / 同步绑定", () => {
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
    // Bun 分支不参与解析。
    expect(config.bun).toBeUndefined();
    const wrangler = config.wrangler!;

    // 入口是 Vite 编译期注入的虚拟模块，不落盘。
    expect(wrangler.account_id).toBe("account-123");
    expect(wrangler.main).toBe(VIRTUAL_ENTRY_ID);
    expect(wrangler.compatibility_date).toBe("2026-11-23");
    expect(wrangler.compatibility_flags).toEqual(["nodejs_compat"]);
    expect(wrangler.assets).toEqual({
      not_found_handling: "single-page-application",
      run_worker_first: ["/v1/api/*"],
    });
    expect(wrangler.placement).toEqual({ mode: "smart" });

    // DO export + migrations 自动声明。
    expect(wrangler.durable_objects).toEqual({
      bindings: [
        { name: "VULTRO_DO", class_name: "VultroDO" },
        { name: "VULTRO_SYNC_DO", class_name: "VultroSyncDO" },
      ],
    });
    expect(wrangler.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["VultroDO", "VultroSyncDO"] },
    ]);

    // D1 / R2 / 同步绑定自动注入。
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

    // defineConfig 不写文件；wrangler 配置由插件在构建时注入。
    expect(existsSync(join(root, "wrangler.jsonc"))).toBe(false);

    // 元数据不可枚举，但 Vite 插件能读到。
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

    // `_generated/` 不新增任何入口文件，保持 Convex 标准结构。
    expect(existsSync(join(root, "convex/_generated/worker.ts"))).toBe(false);
  });

  test("bun 运行时只解析 bun 配置，不生成 wrangler", () => {
    const root = createTempRoot();

    const config = resolveVultroConfig({
      root,
      runtime: "bun",
      prefix: "/v1",
      bun: { port: 4000, hostname: "127.0.0.1", dataDir: "data" },
      cloudflare: {
        // 即使同时写了 cloudflare 段，runtime 不是 cloudflare 时也不会解析。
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

  test("node 运行时解析 node 配置，不生成 wrangler", () => {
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

  test("bun 运行时使用默认端口 / 监听地址 / 数据目录", () => {
    const root = createTempRoot();

    const config = resolveVultroConfig({ root, runtime: "bun" });

    expect(config.bun).toEqual({
      port: 3000,
      hostname: "0.0.0.0",
      dataDir: join(root, ".vultro"),
    });
  });

  test("cloudflare 运行时缺少 cloudflare 段时直接报错", () => {
    const root = createTempRoot();
    expect(() => resolveVultroConfig({ root, runtime: "cloudflare" })).toThrow(
      /cloudflare\.worker/,
    );
  });

  test("docstore d1 / sharded 必须配置 d1（类型 + 运行时）", () => {
    const root = createTempRoot();

    // 类型层面：docstore: "d1" 没有 d1 时不能通过编译。
    const invalid: VultroConfig = {
      root,
      runtime: "cloudflare",
      // @ts-expect-error docstore: "d1" 必须同时配置 cloudflare.d1
      cloudflare: {
        worker: { name: "play", compatibilityDate: "2026-11-23" },
        docstore: "d1",
      },
    };
    void invalid;

    // 运行时层面（JS 用户绕过类型）同样拒绝。
    expect(() =>
      resolveVultroConfig({
        root,
        runtime: "cloudflare",
        cloudflare: {
          worker: { name: "play", compatibilityDate: "2026-11-23" },
          docstore: "d1",
        },
      } as unknown as VultroConfig),
    ).toThrow(/需要同时配置 cloudflare\.d1/);
  });

  test("分片 D1 生成多个 shard 绑定与 shard 数量", () => {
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

  test("env 以纯文本写入 vars，vectorize 单独声明", () => {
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

  test("entry 传字符串时使用自定义入口", () => {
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

  test("frameworkEntry 必须同时配置 prefix，并写入元数据", () => {
    const root = createTempRoot();

    // 缺少 prefix 直接报错：框架需要用它划分 Vultro 与自定义入口的路由边界。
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

    // "/" 和空白归一化后是空前缀，生成的分发器会拼出 "//"，
    // 导致 Vultro 的 /api/* 全部漏给自定义入口，必须按归一化结果拒绝。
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

    // 与顶层 entry 冲突也直接报错：两者都会影响 Worker 主入口。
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

    // 正常配置：元数据带绝对路径，入口选项包含 prefix。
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

    // 非规范前缀在解析阶段统一成 "/v1"：下游 wrangler 路由 / 生成入口
    // 都只处理这一种形态，避免 "v1/" 拼出缺少前导斜杠的路由。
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

  test("docstore: mysql 只声明 secret 变量名", () => {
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

  test("外部 docstore 缺少对应配置时报错", () => {
    const root = createTempRoot();
    const worker = { name: "play", compatibilityDate: "2026-11-23" };

    expect(() =>
      resolveVultroConfig({
        root,
        runtime: "cloudflare",
        cloudflare: { worker, docstore: "mysql" },
      } as unknown as VultroConfig),
    ).toThrow(/需要 cloudflare\.mysql/);
  });

  test("storage / docStore 后端包选择器归一成入口选项", () => {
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

  test("docStore 与 docstore 不能同时配置", () => {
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
    ).toThrow(/不能同时配置/);
  });

  test("Cloudflare 拒绝 local 文件存储", () => {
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
    ).toThrow(/不支持 runtime "cloudflare"/);
  });

  test("Cloudflare 拒绝仅 Bun / Node 可用的 S3 文件存储", () => {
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
    ).toThrow(/可用运行时：bun, node/);
  });
});
