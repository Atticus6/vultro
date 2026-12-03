import { createFileRoute } from "@tanstack/react-router";
import { useEffect } from "react";

/**
 * 兼容官方 dashboard 的 `/settings/pause-deployment` 深链接。
 *
 * 真正的暂停能力在 Vultro 里由部署平台管理（见 General 页说明），这个
 * 路由只负责把旧地址重定向到 General 的对应段落，避免收藏夹 / 文档里的
 * 链接 404。
 */
export const Route = createFileRoute("/settings/pause-deployment")({
  component: PauseDeploymentRedirect,
});

function PauseDeploymentRedirect() {
  const navigate = Route.useNavigate();
  useEffect(() => {
    void navigate({ to: "/settings", replace: true });
  }, [navigate]);
  return null;
}
