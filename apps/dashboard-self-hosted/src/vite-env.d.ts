/// <reference types="vite/client" />

/**
 * Build / runtime environment variables.
 *
 * - `VITE_DEPLOYMENT_URL` / `VITE_ADMIN_KEY`: optional default login credentials; suited to
 *   fixed intranet deployments. Credentials are written to sessionStorage, never localStorage.
 * - `VITE_DEPLOYMENT_NAME`: deployment name shown in the sidebar, optional.
 * - `VITE_USE_CURRENT_DEPLOYMENT_API`: when `"true"`, try the CLI-exposed
 *   `/api/current_deployment` for auto-login (matching the official self-hosted dashboard's
 *   `build:export` behaviour).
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
