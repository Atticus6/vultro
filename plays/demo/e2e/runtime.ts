/** 为每个 Playwright worker 启动独立的 Vultro 后端和 Demo 前端。 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test as base } from "@playwright/test";
import react from "@vitejs/plugin-react";
import { createServer as createVite } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = resolve(root, "../../packages/cli/src/index.ts");
const host = "127.0.0.1";

/** 向系统申请可用端口，避免依赖本机的固定开发端口。 */
async function availablePort(): Promise<number> {
  const server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  await new Promise<void>((done, reject) =>
    server.close((error) => (error ? reject(error) : done())),
  );
  if (!address || typeof address === "string")
    throw new Error("Cannot allocate Vultro port");
  return address.port;
}

interface Deployment {
  /** 独立 Vite 前端地址。 */
  frontend: string;
  /** 带 /convex 前缀的 Vultro 后端地址。 */
  backend: string;
}

/** 用真正的 CLI 选择运行时，为每个 worker 单独保存 SQLite 和 Miniflare 数据。 */
export const test = base.extend<{}, { deployment: Deployment }>({
  deployment: [
    async ({}, use, worker) => {
      const runtime = worker.project.name;
      const directory = await mkdtemp(
        join(tmpdir(), `vultro-playwright-${runtime}-`),
      );
      let stopBackend: (() => Promise<void>) | undefined;
      let frontend: Awaited<ReturnType<typeof createVite>> | undefined;
      try {
        await Promise.all([
          cp(join(root, "convex"), join(directory, "convex"), {
            recursive: true,
          }),
          // convex.config.ts 以相对路径挂载 ../components；临时项目也要带上该目录。
          ...(existsSync(join(root, "components"))
            ? [
                cp(join(root, "components"), join(directory, "components"), {
                  recursive: true,
                }),
              ]
            : []),
          cp(join(root, "package.json"), join(directory, "package.json")),
          symlink(
            join(root, "node_modules"),
            join(directory, "node_modules"),
            "junction",
          ),
        ]);
        const port = await availablePort();
        const backend = `http://${host}:${port}/convex`;
        const child = spawn(
          process.execPath,
          [
            cli,
            "dev",
            directory,
            "--runtime",
            runtime,
            "--port",
            String(port),
            "--no-codegen",
            "--no-dashboard",
            "--lang",
            "en",
          ],
          {
            cwd: directory,
            env: {
              ...process.env,
              VULTRO_PREFIX: "/convex",
              CONVEX_SQLITE_PATH: join(directory, "data.sqlite"),
              CONVEX_STORAGE_DIR: join(directory, "storage"),
              CONVEX_URL: "",
              VULTRO_URL: "",
              VULTRO_AUTH_PRIVATE_KEY: "",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let output = "";
        let cancelReady: (() => void) | undefined;
        stopBackend = async () => {
          cancelReady?.();
          if (
            !child.pid ||
            child.exitCode !== null ||
            child.signalCode !== null
          )
            return;
          const exit = once(child, "exit");
          const force = setTimeout(() => child.kill("SIGKILL"), 7000);
          child.kill("SIGTERM");
          try {
            await exit;
          } finally {
            clearTimeout(force);
          }
        };
        // CLI 在实际请求 /health 成功后才输出 Backend，不只检查端口是否绑定。
        await new Promise<void>((ready, fail) => {
          const timeout = setTimeout(
            () =>
              fail(
                new Error(`Vultro ${runtime} did not become ready:\n${output}`),
              ),
            28_000,
          );
          cancelReady = () => clearTimeout(timeout);
          const append = (chunk: Buffer) => {
            output = (output + chunk.toString()).slice(-16000);
            if (output.includes(`Backend: ${backend}`)) {
              clearTimeout(timeout);
              ready();
            }
          };
          child.stdout.on("data", append);
          child.stderr.on("data", append);
          child.once("error", (error) => {
            clearTimeout(timeout);
            fail(error);
          });
          child.once("exit", (code, signal) => {
            clearTimeout(timeout);
            fail(
              new Error(
                `Vultro ${runtime} exited (${code ?? signal}):\n${output}`,
              ),
            );
          });
        });

        // 加载同一个 React 页面，但让客户端连接本项目所选的独立后端。
        frontend = await createVite({
          root,
          configFile: false,
          envDir: false,
          define: {
            "import.meta.env.VITE_CONVEX_URL": JSON.stringify(backend),
          },
          plugins: [react()],
          cacheDir: join(directory, "vite-cache"),
          server: { host, port: 0 },
        });
        await frontend.listen();
        const address = frontend.httpServer?.address();
        if (!address || typeof address === "string")
          throw new Error("Demo frontend did not listen");
        await use({ frontend: `http://${host}:${address.port}`, backend });
      } finally {
        try {
          await frontend?.close();
        } finally {
          try {
            await stopBackend?.();
          } finally {
            await rm(directory, { recursive: true, force: true });
          }
        }
      }
    },
    { scope: "worker", timeout: 50_000 },
  ],
});

export { expect } from "@playwright/test";
