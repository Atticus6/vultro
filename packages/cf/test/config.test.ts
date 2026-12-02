import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VIRTUAL_ENTRY_ID,
  defineConfig,
  readVultroConfigMetadata,
  VULTRO_CONFIG_METADATA_KEY,
} from "../src/config.ts";

/**
 * `defineConfig` 是构建期配置：不启动 Worker、不加载用户模块，只做
 * 「选项 → wrangler 配置」的翻译。因此测试用系统临时目录即可。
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
  test("生成 wrangler 配置并注入 DO / D1 / R2 / 同步绑定", () => {
    const root = createTempRoot();

    const config = defineConfig({
      root,
      worker: {
        name: "play",
        compatibilityDate: "2026-11-23",
        assets: {
          not_found_handling: "single-page-application",
          run_worker_first: ["/v1/api/*"],
        },
        placement: { mode: "smart" },
      },
      entry: { prefix: "/v1", docstore: "d1" },
      d1: { name: "vultro-play" },
      r2: { name: "vultro-play-storage" },
      sync: { shards: 4, regions: "enam,weur,apac,eeur" },
    });

    const wrangler = config.wrangler;

    // 入口是 Vite 编译期注入的虚拟模块，不落盘。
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

    // defineConfig 不写文件；wrangler 配置直接在 vite.config.ts 里交给插件。
    expect(existsSync(join(root, "wrangler.jsonc"))).toBe(false);

    // 元数据不可枚举，但 Vite 插件能读到。
    expect(Object.keys(config)).toEqual(["wrangler"]);
    const metadata = readVultroConfigMetadata(config);
    expect(metadata).toMatchObject({
      rootDir: root,
      convexDir: join(root, "convex"),
      entryPath: VIRTUAL_ENTRY_ID,
      entryOptions: { prefix: "/v1", docstore: "d1" },
      generatedEntry: true,
    });
    expect(
      (config as unknown as Record<string, unknown>)[VULTRO_CONFIG_METADATA_KEY],
    ).toBe(metadata);

    // `_generated/` 不新增任何入口文件，保持 Convex 标准结构。
    expect(existsSync(join(root, "convex/_generated/worker.ts"))).toBe(false);
  });

  test("分片 D1 生成多个 shard 绑定与 shard 数量", () => {
    const root = createTempRoot();

    const config = defineConfig({
      root,
      worker: { name: "sharded", compatibilityDate: "2026-11-23" },
      d1: { name: "db", shards: 2, shardNames: ["left", "right"] },
    });

    expect(config.wrangler.d1_databases).toEqual([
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
    expect(config.wrangler.vars?.VULTRO_D1_SHARD_COUNT).toBe("2");
  });

  test("env 以纯文本写入 vars，vectorize 单独声明", () => {
    const root = createTempRoot();

    const config = defineConfig({
      root,
      worker: { name: "play", compatibilityDate: "2026-11-23" },
      env: { FEATURE_FLAG: "on", RETRY_COUNT: 3 },
      vectorize: { index: "my-index" },
    });

    expect(config.wrangler.vars).toMatchObject({
      FEATURE_FLAG: "on",
      RETRY_COUNT: "3",
    });
    expect(config.wrangler.vectorize).toEqual([
      { binding: "VULTRO_VECTORIZE", index_name: "my-index" },
    ]);
  });

  test("env 可以覆盖自动注入的文本变量", () => {
    const root = createTempRoot();

    const config = defineConfig({
      root,
      worker: { name: "play", compatibilityDate: "2026-11-23" },
      d1: { name: "db" },
      env: { VULTRO_D1_SHARD_COUNT: "7" },
    });

    expect(config.wrangler.vars?.VULTRO_D1_SHARD_COUNT).toBe("7");
  });

  test("entry 传字符串时使用自定义入口", () => {
    const root = createTempRoot();

    const config = defineConfig({
      root,
      worker: { name: "play", compatibilityDate: "2026-11-23" },
      entry: "./src/custom-entry.ts",
    });

    expect(config.wrangler.main).toBe("./src/custom-entry.ts");
    expect(readVultroConfigMetadata(config)).toMatchObject({
      entryPath: join(root, "src/custom-entry.ts"),
      entryOptions: undefined,
      generatedEntry: false,
    });
  });
});
