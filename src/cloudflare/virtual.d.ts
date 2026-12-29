/** Vite 虚拟 Convex 注册表模块声明。 */
declare module "virtual:vultro-convex-registry" {
  const registry: import("../vite/registry.ts").VultroConvexRegistry;
  export default registry;
}

/** 只桥接 workerd 的模块入口，类与平台类型沿用 Cloudflare 官方声明。 */
declare module "cloudflare:workers" {
  export const DurableObject: typeof import("@cloudflare/workers-types").CloudflareWorkersModule.DurableObject;
}
