/** Vultro 自身的 Worker 环境变量；平台类型由 Cloudflare 提供。 */
import type { R2Bucket } from "@cloudflare/workers-types";

/** Cloudflare Worker 的 env（wrangler.json 里声明的绑定与变量）。 */
export interface CloudflareEnvLike {
  /** 插件默认创建的 R2 bucket binding。 */
  VULTRO_R2?: R2Bucket;
  /** 兼容用户手动声明的其它 R2 binding 名称。 */
  R2?: R2Bucket;
  FILES?: R2Bucket;
  /** Convex 管理 token（wrangler vars / secret）。 */
  CONVEX_ADMIN_TOKEN?: string;
  /** 外部访问地址（生成文件绝对 URL 用）。 */
  CONVEX_URL?: string;
  /** 旧字段兼容：Vultro 平台注入的 token / 地址。 */
  VULTRO_ADMIN_TOKEN?: string;
  VULTRO_DEPLOYMENT_URL?: string;
  [key: string]: unknown;
}
