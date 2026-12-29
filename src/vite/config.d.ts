/** Vultro Vite 插件生成的公开配置，仅包含可在浏览器使用的路径。 */
declare module "virtual:vultro/config" {
  /** 本地后端的挂载前缀；根路径挂载时为空字符串。 */
  export const prefix: string;
  /** 客户端使用的地址；显式 VITE_CONVEX_URL 优先，否则使用挂载路径。 */
  export const convexUrl: string;
  /** 显式配置的 DO 实例命名空间；旧静态部署可省略。 */
  export const namespace: string | undefined;
  /** 用路径参数生成客户端连接地址，缺少参数或值不合法时抛错。 */
  export function getConvexUrl(params: Record<string, string>): string;
}
