import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// `cf/config` 在构建期由 Node 执行；只读取非敏感的 Vectorize 索引名。
// 未设置时完全不声明 Vectorize 绑定，避免本地 / 测试环境找不到索引。
declare const process: { env: Record<string, string | undefined> };
const vectorizeIndexName = process.env.VULTRO_VECTORIZE_INDEX_NAME;
const useVectorizeBinding = process.env.VULTRO_VECTORIZE_USE_BINDING === "true";
const d1ShardCount = Number(process.env.VULTRO_D1_SHARD_COUNT ?? 0);

export default defineConfig({
	worker: {
		name: "play",
		compatibilityDate: "2026-11-23",
		entrypoint,
		// 浏览器端是 React SPA；API 与 WebSocket 请求交给 Worker，
		// 其余路径由 Cloudflare Assets 服务（未知路径回退到 index.html）。
		assets: {
			htmlHandling: "auto-trailing-slash",
			notFoundHandling: "single-page-application",
			runWorkerFirst: [
				"/api/*",
				"/_dashboard",
				"/_dashboard/*",
				"/_storage/*",
				"/_http",
				"/_http/*",
				"/_sync/*",
				"/list_usage_limits",
				"/get_current_usage",
				"/create_usage_limit",
				"/update_usage_limit/*",
				"/delete_usage_limit/*",
				"/pause_deployment",
				"/unpause_deployment",
				"/create_log_stream",
				"/update_log_stream/*",
				"/delete_log_stream/*",
				"/data/*",
				"/health",
			],
		},
		// Worker 使用 Cloudflare Smart Placement；SyncDO 另由 VULTRO_SYNC_REGIONS
		// 控制每个 shard 的 locationHint（区域亲和）。
		placement: { mode: "smart" },
		// 声明两个 SQLite-backed Durable Object：
		// - VultroDO：事务 + 文档存储
		// - VultroSyncDO：WebSocket 订阅与广播
		exports: {
			VultroDO: exports.durableObject({ storage: "sqlite" }),
			VultroSyncDO: exports.durableObject({ storage: "sqlite" }),
		},
		// 把 DO 命名空间注入到 Worker / DO 的 env 中。
		env: {
			VULTRO_DO: bindings.durableObject({
				worker: "play",
				exportName: "VultroDO",
			}),
			VULTRO_SYNC_DO: bindings.durableObject({
				worker: "play",
				exportName: "VultroSyncDO",
			}),
			// 是否把 SyncDO 的连接当作「本机受信」。
			//
			// DO 收到的请求是 Worker 转发的，hostname 来自可伪造的 Host 头，
			// 所以**不能**用它判断来源。默认不受信，靠 VULTRO_ADMIN_TOKEN 鉴权。
			//
			// 本地开发不想配 token 时显式设置 VULTRO_TRUST_LOCALHOST=true
			// （`cf dev` 会读 .dev.vars 或当前 shell 的环境变量）。
			VULTRO_TRUST_LOCALHOST: bindings.text(
				process.env.VULTRO_TRUST_LOCALHOST === "true" ? "true" : "false",
			),
			// 文件内容写入 R2；本地 `cf dev` 会自动启动 R2 模拟器。
			VULTRO_R2: bindings.r2({ name: "vultro-play-storage" }),
			// deployment 快照写穿到 D1；本地 `cf dev` 会自动创建 D1 模拟库。
			VULTRO_D1: bindings.d1({ name: "vultro-play" }),
			VULTRO_D1_SHARD_COUNT: bindings.text(String(d1ShardCount)),
			...(d1ShardCount > 0
				? Object.fromEntries(
						Array.from({ length: d1ShardCount }, (_, index) => [
							`VULTRO_D1_${index}`,
							bindings.d1({
								name:
									process.env[`VULTRO_D1_SHARD_${index}_NAME`] ??
									`vultro-play-shard-${index}`,
							}),
						]),
					)
				: {}),
			// SyncDO 分片数量；提交后会把版本 fan-out 到所有 shard。
			VULTRO_SYNC_SHARDS: bindings.text("4"),
			// shard 0..3 分别固定到这些 Durable Object locationHint。
			VULTRO_SYNC_REGIONS: bindings.text("enam,weur,apac,eeur"),
			// 可选 countryMap / regionMap：JSON 字符串，例如 {"DE":"weur"}。
			VULTRO_SYNC_COUNTRY_MAP: bindings.text(process.env.VULTRO_SYNC_COUNTRY_MAP ?? ""),
			VULTRO_SYNC_REGION_MAP: bindings.text(process.env.VULTRO_SYNC_REGION_MAP ?? ""),
			VULTRO_SYNC_DEFAULT_REGION: bindings.text(
				process.env.VULTRO_SYNC_DEFAULT_REGION ?? "",
			),
			VULTRO_SYNC_USE_COLO: bindings.text(process.env.VULTRO_SYNC_USE_COLO ?? ""),
			// `d1` / `sharded` / `sqlite`；sharded 需要 VULTRO_D1_SHARD_COUNT > 0。
			VULTRO_DOCSTORE: bindings.text(process.env.VULTRO_DOCSTORE ?? "d1"),
			// 可选外部 Vectorize：生产用真实 binding；本地默认走 HTTP 适配器，
			// 避免 cf dev 的 "needs to be run remotely" 限制。
			VULTRO_VECTORIZE_INDEX_NAME: bindings.secret(),
			VULTRO_VECTORIZE_API_TOKEN: bindings.secret(),
			VULTRO_VECTORIZE_ACCOUNT_ID: bindings.secret(),
			VULTRO_VECTORIZE_NAMESPACE: bindings.secret(),
			VULTRO_VECTORIZE_API_BASE: bindings.secret(),
			...(useVectorizeBinding && vectorizeIndexName
				? {
						VULTRO_VECTORIZE: bindings.vectorize({
							name: vectorizeIndexName,
						}),
						VULTRO_VECTORIZE_NAMESPACE: bindings.text(
							process.env.VULTRO_VECTORIZE_NAMESPACE ?? "vultro",
						),
					}
				: {}),
			// 可选 Cloudflare / 云账单配置。全部用 secret 绑定声明：
			// 值由 .dev.vars（本地）或 Cloudflare secrets（生产）提供，
			// 绝不把 token 或环境变量内联进配置文件 / 构建产物。
			VULTRO_CLOUDFLARE_API_TOKEN: bindings.secret(),
			VULTRO_CLOUDFLARE_ACCOUNT_ID: bindings.secret(),
			VULTRO_CLOUDFLARE_ZONE_ID: bindings.secret(),
			VULTRO_CLOUDFLARE_D1_DATABASE_ID: bindings.secret(),
			VULTRO_CLOUDFLARE_AI_GATEWAY_ID: bindings.secret(),
			VULTRO_CLOUDFLARE_API_BASE: bindings.secret(),
			VULTRO_CLOUDFLARE_WORKER_NAME: bindings.secret(),
			VULTRO_CLOUD_TEAM_NAME: bindings.secret(),
			VULTRO_CLOUD_PROJECT_NAME: bindings.secret(),
			VULTRO_CLOUD_BILLING_URL: bindings.secret(),
			VULTRO_CLOUD_BILLING_TOKEN: bindings.secret(),
		},
	},
});
