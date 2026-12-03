/// <reference types="vite/client" />

/**
 * 构建 / 运行时环境变量。
 *
 * - `VITE_DEPLOYMENT_URL` / `VITE_ADMIN_KEY`：可选的默认登录凭据；适合
 *   内网固定部署。凭据会被写入 sessionStorage，不会进入 localStorage。
 * - `VITE_DEPLOYMENT_NAME`：侧边栏展示的部署名，可选。
 * - `VITE_USE_CURRENT_DEPLOYMENT_API`：设为 `"true"` 时尝试从 CLI 暴露的
 *   `/api/current_deployment` 自动登录（与官方 self-hosted dashboard 的
 *   `build:export` 行为一致）。
 */
interface ImportMetaEnv {
  readonly VITE_DEPLOYMENT_URL?: string;
  readonly VITE_ADMIN_KEY?: string;
  readonly VITE_DEPLOYMENT_NAME?: string;
  readonly VITE_USE_CURRENT_DEPLOYMENT_API?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
