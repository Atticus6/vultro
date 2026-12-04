/**
 * 文档站共享类型。
 *
 * `scripts/content.ts` 生成 `src/generated/docs.json` 时使用这些类型，
 * 客户端组件也从这里读取。类型放在 content 目录，避免构建脚本和运行时
 * 各自维护一份容易漂移的接口。
 */

/** 页面内的一个标题（用于右侧目录）。 */
export interface DocHeading {
  id: string;
  text: string;
  depth: number;
}

/** 上一篇 / 下一篇导航。 */
export interface DocLink {
  title: string;
  href: string;
}

/** 侧边栏里的一页。 */
export interface NavPage {
  href: string;
  title: string;
  description?: string;
}

/** 侧边栏分组。 */
export interface NavGroup {
  title?: string;
  pages: NavPage[];
}

/** 顶层文档分区。 */
export interface NavSection {
  id: string;
  title: string;
  description: string;
  icon: string;
  groups: NavGroup[];
}

/** 一页已经渲染好的文档。 */
export interface DocPage {
  /** 唯一 URL，例如 `/docs/core/functions`。 */
  href: string;
  /** 源文件 id，例如 `core/functions`。 */
  file: string;
  title: string;
  description: string;
  /** 所属分区 id。 */
  section: string;
  /** 所属分区标题，面包屑使用。 */
  sectionTitle: string;
  /** Markdown 转成的 HTML。内容来自仓库内受信任文件。 */
  html: string;
  headings: DocHeading[];
  /** 去掉标签后的纯文本，供客户端搜索使用。 */
  text: string;
  prev?: DocLink;
  next?: DocLink;
}

/** 首页展示的高亮代码片段。 */
export interface HomeSnippet {
  label: string;
  lang: string;
  html: string;
}

/** `src/generated/docs.json` 的完整形状。 */
export interface DocsData {
  sections: NavSection[];
  pages: Record<string, DocPage>;
  /** 按导航顺序排列的页面 URL。 */
  pageList: string[];
  snippets: HomeSnippet[];
}
