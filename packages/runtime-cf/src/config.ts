/**
 * ============================================================================
 * @vultro/runtime-cf/config
 * ============================================================================
 *
 * `vultro.config.ts` 的 `defineConfig` 与 resolver 现在放在
 * `@vultro/core/config`：它是纯数据 / 路径归一化逻辑，不依赖任何 Cloudflare
 * 运行时能力。放在 core 后，`@vultro/vite-plugin` 不需要为了读取配置而
 * 依赖整个 Cloudflare 适配层。
 *
 * 这个入口保留给应用代码（`apps/play/vultro.config.ts` 等）使用，
 * 避免破坏已有的 `import { defineConfig } from "@vultro/runtime-cf/config"`。
 */
export * from "@vultro/core/config";
