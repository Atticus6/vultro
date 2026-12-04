/**
 * 静态预览服务器。
 *
 * `vite preview` 对无扩展名路径会回退到 SPA 首页，导致 `/docs/core` 在本地
 * 预览时拿到首页 HTML。静态托管真正上线时通常优先找目录 index 或同名
 * `.html`，所以这里用一个很小的服务器模拟真实行为：
 *
 * - `/docs/core` → `dist/docs/core/index.html` 或 `dist/docs/core.html`；
 * - 静态资源直接返回；
 * - 找不到时返回 `dist/404.html`（HTTP 404），而不是首页。
 *
 * 只用于本地预览，不参与生产部署。
 */

import { extname, join, normalize, resolve } from "node:path";

const distDir = resolve(process.cwd(), "dist");
const port = Number(process.env.PORT ?? 6791);

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function safePath(pathname: string): string | undefined {
  const decoded = decodeURIComponent(pathname);
  const candidate = resolve(distDir, `.${normalize(decoded)}`);
  return candidate.startsWith(distDir) ? candidate : undefined;
}

async function fileResponse(path: string): Promise<Response | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  return new Response(file, {
    headers: {
      "content-type": contentTypes[extname(path)] ?? "application/octet-stream",
    },
  });
}

const server = Bun.serve({
  port,
  async fetch(request) {
    const url = new URL(request.url);
    let pathname = url.pathname;

    if (pathname.endsWith("/")) pathname += "index.html";

    const direct = safePath(pathname);
    if (!direct) return new Response("Bad request", { status: 400 });

    const candidates = [direct, `${direct}.html`, join(direct, "index.html")];
    for (const candidate of candidates) {
      const response = await fileResponse(candidate);
      if (response) return response;
    }

    const notFound = await fileResponse(join(distDir, "404.html"));
    if (notFound) {
      return new Response(notFound.body, {
        status: 404,
        headers: notFound.headers,
      });
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(`docs preview: http://localhost:${server.port}`);
