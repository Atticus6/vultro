import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nitro } from "@vultro/nitro/vite";

/**
 * 演示前端同时构建 React 客户端和 Nitro 服务端：react() 处理 JSX / Fast Refresh，
 * nitro() 挂载 /convex 协议路由并把前端产物打进 .output。
 */
export default defineConfig({
  server: {
    port: 4000,
  },
  resolve: { tsconfigPaths: true },
  plugins: [react(), nitro()],
});
