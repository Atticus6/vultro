# @vultro/docs

Vultro 项目文档站，使用 **Vite + React + TanStack Router** 做静态生成（SSG），
不依赖 Fumadocs / Next.js。当前只提供中文文档。

## 开发

```bash
bun install
cd apps/docs
bun run dev
```

打开 <http://localhost:6791>。内容变化会自动重新生成
`src/generated/docs.json` 并刷新页面。

## 构建与预览

```bash
bun run build
bun run preview   # http://localhost:6791
```

`build` 分三步：

1. `vite build`：客户端 JS/CSS + `dist/index.html` 模板；
2. `vite build --ssr src/entry-server.tsx --outDir dist-server`：SSR 渲染入口；
3. `bun scripts/prerender.ts`：为每个文档 URL 生成静态 HTML（
   `route/index.html`，首页为 `dist/index.html`）。

产物在 `dist/`，可直接部署到 Cloudflare Pages、Netlify、Nginx 或任意静态
文件服务器。

## 目录

```text
content/
  nav.ts                 分区 / 分组 / 页面顺序
  snippets.ts            首页代码示例
  types.ts               共享类型
  docs/overview/*.md     总览
  docs/core/*.md         核心运行时
  docs/cloudflare/*.md   Cloudflare
  docs/bun/*.md          Bun
  docs/node/*.md         Node
  docs/tooling/*.md      工具与迁移
scripts/
  content.ts             Markdown → HTML / TOC / 搜索索引
  prerender.ts           静态页面生成
  preview.ts             本地静态预览服务器
src/
  components/            布局、搜索、主题、UI
  pages/                 首页 / 文档页 / 404
  router.tsx             TanStack Router 路由树
  entry-client.tsx       客户端入口
  entry-server.tsx       SSR 渲染入口
  generated/docs.json    构建期生成，勿手改
  styles/global.css      主题 + 文档排版
```

## 写文档

1. 在 `content/docs/<section>/<page>.md` 新建 Markdown；
2. 在 `content/nav.ts` 的对应分区里登记 `<section>/<page>`；
3. 写 frontmatter：

```md
---
title: 页面标题
description: 一句话说明。
---
```

约定：

- 不要再写一级标题（`#`），页面组件会渲染 frontmatter 里的 `title`；
- 用 `##` / `###` 组织小节，右侧目录会自动生成；
- 代码块使用带语言标记的围栏，构建期用 Shiki 高亮；
- 站内链接写 `/docs/...`，正文点击会被拦截为 SPA 导航；
- 未登记的 Markdown 文件会让构建直接报错，避免漏页。

## 技术说明

- `scripts/content.ts` 用 marked + Shiki 生成 HTML、目录和纯文本搜索索引；
- 搜索完全在客户端内存里完成，不需要后端；
- 主题使用 `@vultro/ui` 的 shadcn + Tailwind v4 主题变量；
- SSG 页面输出完整 `title` / `description` / `og:*`，便于 SEO；
- 客户端用 `createRoot` 接管交互（不使用 hydration，原因见
  `src/entry-client.tsx` 的注释）。
