/**
 * 文档数据访问层。
 *
 * `src/generated/docs.json` 由 `scripts/content.ts` 在构建期生成。这里只做
 * 类型收窄和 URL 归一化，避免各组件重复写 `docsData.pages[pathname]`。
 */

import raw from "../generated/docs.json";
import type { DocsData, DocPage, NavSection } from "../../content/types";

/** 生成数据的强类型视图。 */
export const docsData = raw as DocsData;

export const siteName = "Vultro";
export const siteDescription =
  "一个 Convex 兼容后端运行时：同一份用户函数可以运行在 Cloudflare、Bun 和 Node 上。";
export const githubUrl = "https://github.com/Atticus6/vultro";

/**
 * 去掉末尾斜杠，统一成生成数据里的 key。
 * `/` 保持原样，避免把首页归一化成空字符串。
 */
export function normalizePath(pathname: string): string {
  if (pathname === "/") return "/";
  return pathname.replace(/\/+$/, "");
}

/** 根据当前 URL 找文档页；找不到时返回 undefined。 */
export function getDocPage(pathname: string): DocPage | undefined {
  return docsData.pages[normalizePath(pathname)];
}

/** 根据分区 id 找分区。 */
export function getSection(id: string): NavSection | undefined {
  return docsData.sections.find((section) => section.id === id);
}

/** 找到某页所属的分区。 */
export function getSectionForPage(page: DocPage): NavSection | undefined {
  return getSection(page.section);
}

/** 每个静态页面在 `<title>` 与 `<meta name="description">` 里使用的信息。 */
export function getPageMeta(pathname: string): {
  title: string;
  description: string;
} {
  const path = normalizePath(pathname);
  if (path === "/") {
    return {
      title: `${siteName} — Convex 兼容后端运行时`,
      description: siteDescription,
    };
  }
  const page = getDocPage(path);
  if (page) {
    return {
      title: `${page.title} | ${siteName} 文档`,
      description: page.description || siteDescription,
    };
  }
  return {
    title: `页面不存在 | ${siteName} 文档`,
    description: "没有找到这个页面，可能链接已经过期。",
  };
}

/** 首页运行时卡片使用的三个入口。 */
export const runtimeEntries = [
  {
    id: "cloudflare",
    title: "Cloudflare",
    href: "/docs/cloudflare",
    tagline: "Durable Objects + Worker",
    description:
      "事务跑在单个 Durable Object 里，天然串行提交；可选 D1、R2、Hyperdrive / MySQL。",
  },
  {
    id: "bun",
    title: "Bun",
    tagline: "Bun.serve + Bun.SQL",
    description:
      "单进程即可跑完整后端，SQLite 与文件字节都落在 .vultro/，备份一个目录就够。",
    href: "/docs/bun",
  },
  {
    id: "node",
    title: "Node",
    tagline: "node:http + node:sqlite + ws",
    description:
      "不依赖 Bun 专属 API，部署到任意 Node 22+ 主机；同步协议与另外两个运行时完全一致。",
    href: "/docs/node",
  },
] as const;
