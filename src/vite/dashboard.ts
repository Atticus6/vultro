/** 在 Vite 输出监听地址时附上托管 Dashboard 链接，只连接本机的 Convex 后端。 */
import type { ViteDevServer } from "vite";

export function printEmbeddedDashboard(
  server: ViteDevServer,
  prefix: string,
): void {
  const printUrls = server.printUrls.bind(server);
  server.printUrls = () => {
    printUrls();
    const local = server.resolvedUrls?.local.find((url) => {
      return ["localhost", "127.0.0.1", "[::1]"].includes(
        new URL(url).hostname,
      );
    });
    if (!local) return;

    const deployment = new URL(prefix || "/", local);
    const dashboard = new URL("https://dashboard-embedded.vultro.app/");
    // 只输出部署地址，管理密钥由 Dashboard 用户自行输入。
    dashboard.searchParams.set("deploymentUrl", deployment.href);
    server.config.logger.info(`  ➜  Dashboard: ${dashboard.href}`);
  };
}
