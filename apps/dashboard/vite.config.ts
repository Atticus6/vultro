import { defineConfig } from "vite";

import { tanstackRouter } from "@tanstack/router-plugin/vite";

import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

import { workerdBackend } from "./vite-plugin-workerd.ts";

const config = defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    tailwindcss(),
    tanstackRouter({ target: "react", autoCodeSplitting: true }),
    viteReact(),
    // dev 时把 backend/index.ts 打包后交给 workerd，并由 Vite 在同一端口转发
    // /_vultro、/api、/_storage、/health 这些路径（可用 paths 覆盖）。
    workerdBackend(),
  ],
});

export default config;
