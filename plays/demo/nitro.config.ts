import { defineConfig } from "nitro";
import { vultroNitro } from "@vultro/nitro";

export default defineConfig({
  preset: "bun",
  modules: [vultroNitro({ prefix: "/convex" })],
  serverDir: "./server",
});
