/**
 * SSG 预渲染脚本。
 *
 * 前置产物：
 * - `dist/index.html`（Vite 客户端构建的模板，含 JS/CSS 资源引用）；
 * - `dist-server/entry-server.js`（Vite SSR 构建的渲染入口）。
 *
 * 对每个文档 URL 调用 `render(url)`，把 HTML 注入模板的 `#root`，同时写入
 * 正确的 title / description / og 标签，最后输出：
 *   dist/index.html
 *   dist/docs/index.html
 *   dist/docs/<section>/<page>/index.html
 *   dist/404.html
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
// dist-server 由 `bun run build:server` 生成；首次类型检查时可能还不存在。
// 用 @ts-ignore 而不是 @ts-expect-error，避免构建过一次后又报「指令未使用」。
// @ts-ignore 构建期产物，类型由 src/entry-server.tsx 的导出决定
import { render } from "../dist-server/entry-server.js";
import type { DocsData } from "../content/types";

const appRoot = process.cwd();
const distDir = join(appRoot, "dist");
const templatePath = join(distDir, "index.html");
const dataPath = join(appRoot, "src/generated/docs.json");

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function replaceOnce(source: string, pattern: RegExp, value: string): string {
  if (!pattern.test(source)) return source;
  return source.replace(pattern, value);
}

function injectHead(template: string, title: string, description: string): string {
  let html = template;
  html = replaceOnce(html, /<title>.*?<\/title>/s, `<title>${escapeHtml(title)}</title>`);
  html = replaceOnce(
    html,
    /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/s,
    `<meta name="description" content="${escapeHtml(description)}" />`,
  );
  html = replaceOnce(
    html,
    /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/s,
    `<meta property="og:title" content="${escapeHtml(title)}" />`,
  );
  html = replaceOnce(
    html,
    /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/s,
    `<meta property="og:description" content="${escapeHtml(description)}" />`,
  );
  return html;
}

function outputPath(route: string): string {
  if (route === "/") return join(distDir, "index.html");
  return join(distDir, route.replace(/^\//, ""), "index.html");
}

const data = JSON.parse(await readFile(dataPath, "utf8")) as DocsData;
const template = await readFile(templatePath, "utf8");

const routes = ["/", ...data.pageList.filter((href) => href !== "/")];
let rendered = 0;

for (const route of routes) {
  const page = data.pages[route];
  const title =
    route === "/"
      ? "Vultro — Convex 兼容后端运行时"
      : page
        ? `${page.title} | Vultro 文档`
        : "Vultro 文档";
  const description =
    page?.description ||
    "Vultro 是一个 Convex 兼容后端运行时，同一份用户函数可以运行在 Cloudflare、Bun 和 Node 上。";

  const { html: body } = await render(route);
  let html = template.replace(/<div id="root"><\/div>/, `<div id="root">${body}</div>`);
  html = injectHead(html, title, description);

  const file = outputPath(route);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, html, "utf8");
  rendered += 1;
}

// 404：用同一个 Router 渲染一个不存在的路径，走 notFoundComponent。
try {
  const { html: body } = await render("/__not_found__");
  let html = template.replace(/<div id="root"><\/div>/, `<div id="root">${body}</div>`);
  html = injectHead(
    html,
    "页面不存在 | Vultro 文档",
    "没有找到这个页面，可能链接已经过期。",
  );
  await writeFile(join(distDir, "404.html"), html, "utf8");
} catch (error) {
  console.warn(
    `[prerender] 404 页面渲染失败：${
      error instanceof Error ? error.message : String(error)
    }`,
  );
}

// 给 AI / 爬虫一个简单的页面索引；链接使用站内相对路径。
const lines = [
  "# Vultro 文档",
  "",
  "> Convex 兼容后端运行时：同一份用户函数可以运行在 Cloudflare、Bun 和 Node 上。",
  "",
];
for (const section of data.sections) {
  lines.push(`## ${section.title}`, "");
  for (const group of section.groups) {
    for (const page of group.pages) {
      lines.push(`- [${page.title}](${page.href}): ${page.description ?? ""}`);
    }
  }
  lines.push("");
}
await writeFile(join(distDir, "llms.txt"), `${lines.join("\n")}\n`, "utf8");

console.log(`[prerender] rendered ${rendered} routes + 404.html + llms.txt`);
