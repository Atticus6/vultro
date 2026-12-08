/**
 * ============================================================================
 * @vultro/runtime-cf/config
 * ============================================================================
 *
 * `defineConfig` and the resolver for `vultro.config.ts` now live in
 * `@vultro/core/config`: they are pure data / path normalization logic and do not
 * depend on any Cloudflare runtime capability. Keeping them in core means
 * `@vultro/vite-plugin` no longer has to depend on the whole Cloudflare adapter
 * just to read the configuration.
 *
 * This entry point is kept for application code (`apps/play/vultro.config.ts`
 * and similar) so existing `import { defineConfig } from "@vultro/runtime-cf/config"`
 * statements keep working.
 */
export * from "@vultro/core/config";
