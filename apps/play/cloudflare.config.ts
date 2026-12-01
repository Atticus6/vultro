import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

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
			runWorkerFirst: ["/api/*", "/_dashboard", "/_dashboard/*", "/health"],
		},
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
		},
	},
});
