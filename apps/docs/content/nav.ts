/**
 * 文档站导航配置。
 *
 * 这份配置是「唯一事实来源」：构建脚本会按这里的顺序读取 Markdown，
 * 生成 `src/generated/docs.json` 供客户端和 SSG 共用。新增页面时：
 *
 * 1. 在 `content/docs/<section>/<page>.md` 写正文；
 * 2. 在下面的 `pages` 里登记 `<section>/<page>`；
 * 3. 跑一次 `bun run dev` 或 `bun run build`。
 *
 * 如果漏登记或写错路径，构建脚本会直接报错，避免生成一个悄悄缺页的站点。
 */

/** 侧边栏与首页运行时卡片共用的图标名。 */
export type SectionIcon = "compass" | "boxes" | "cloud" | "zap" | "server" | "wrench";

/** 一组页面（侧边栏里的分组标题）。 */
export interface NavGroupConfig {
  /** 分组标题；空字符串表示不显示分组标题。 */
  title?: string;
  /** 页面文件 id，例如 `core/functions`，相对于 `content/docs/`。 */
  pages: string[];
}

/** 一个顶层文档分区（对应左侧分区选择器里的一项）。 */
export interface NavSectionConfig {
  id: string;
  title: string;
  description: string;
  icon: SectionIcon;
  groups: NavGroupConfig[];
}

export const navigation: NavSectionConfig[] = [
  {
    id: "overview",
    title: "总览",
    description: "Vultro 是什么、能做什么，以及和 Convex 的兼容边界。",
    icon: "compass",
    groups: [
      {
        pages: ["overview/index", "overview/architecture", "overview/compatibility"],
      },
    ],
  },
  {
    id: "core",
    title: "核心运行时",
    description: "与平台无关的内核：函数、事务、查询、同步与系统能力。",
    icon: "boxes",
    groups: [
      {
        title: "基础",
        pages: ["core/index", "core/functions", "core/schema", "core/database"],
      },
      {
        title: "实时与接口",
        pages: ["core/realtime", "core/http"],
      },
      {
        title: "运行时能力",
        pages: [
          "core/storage",
          "core/scheduler",
          "core/auth",
          "core/components",
          "core/snapshots",
        ],
      },
      {
        title: "运维",
        pages: ["core/operations"],
      },
    ],
  },
  {
    id: "cloudflare",
    title: "Cloudflare",
    description: "Durable Objects + Worker 的部署形态、绑定与外部 SQL。",
    icon: "cloud",
    groups: [
      {
        title: "入门",
        pages: ["cloudflare/index"],
      },
      {
        title: "配置",
        pages: ["cloudflare/config", "cloudflare/docstore", "cloudflare/sync"],
      },
      {
        title: "进阶",
        pages: ["cloudflare/rpc"],
      },
    ],
  },
  {
    id: "bun",
    title: "Bun",
    description: "Bun.serve + Bun.SQL，单进程即可跑完整后端。",
    icon: "zap",
    groups: [
      {
        title: "入门",
        pages: ["bun/index"],
      },
      {
        title: "使用",
        pages: ["bun/runtime", "bun/storage", "bun/deploy"],
      },
    ],
  },
  {
    id: "node",
    title: "Node",
    description: "node:http + node:sqlite + ws，部署到任意 Node 主机。",
    icon: "server",
    groups: [
      {
        title: "入门",
        pages: ["node/index"],
      },
      {
        title: "使用",
        pages: ["node/runtime", "node/deploy"],
      },
    ],
  },
  {
    id: "tooling",
    title: "工具与迁移",
    description: "CLI、codegen、Vite 插件、测试、Dashboard 与数据迁移。",
    icon: "wrench",
    groups: [
      {
        title: "开发工具",
        pages: ["tooling/index", "tooling/cli", "tooling/vite-plugin", "tooling/test"],
      },
      {
        title: "运维与迁移",
        pages: ["tooling/dashboard", "tooling/migration"],
      },
    ],
  },
];
