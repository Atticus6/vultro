/**
 * 文档内容生成器。
 *
 * 职责：
 * - 读取 `content/docs` 下的 Markdown 与 `content/nav.ts`；
 * - 用 marked + Shiki 把 Markdown 转成带语法高亮的 HTML；
 * - 提取 h2/h3 目录、纯文本搜索内容、上一篇 / 下一篇；
 * - 输出 `src/generated/docs.json`，让 Vite 客户端和 SSG 脚本共用同一份数据。
 *
 * 为什么在构建期生成，而不是客户端解析 Markdown：
 * - 页面 HTML 在 SSG 阶段就已经完整，首屏没有解析成本；
 * - 语法高亮、标题 id、搜索索引只算一次；
 * - 客户端不需要携带 marked / Shiki 这些体积较大的构建依赖。
 */

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import GithubSlugger from "github-slugger";
import matter from "gray-matter";
import { Marked, type Tokens } from "marked";
import { markedHighlight } from "marked-highlight";
import { createHighlighter, type Highlighter } from "shiki";
import { navigation } from "../content/nav.ts";
import { homeSnippets } from "../content/snippets.ts";
import type {
  DocHeading,
  DocLink,
  DocPage,
  DocsData,
  HomeSnippet,
  NavGroup,
  NavSection,
} from "../content/types";

/** 应用根目录（`apps/docs`）。Turbo 与 CI 都会在包目录内执行脚本。 */
const appRoot = process.cwd();
const contentRoot = join(appRoot, "content/docs");
const outputFile = join(appRoot, "src/generated/docs.json");

/** Shiki 支持的语言；未知语言回退到 `text`。 */
const shikiLangs = [
  "ts",
  "tsx",
  "js",
  "jsx",
  "json",
  "jsonc",
  "bash",
  "markdown",
  "html",
  "css",
  "sql",
  "yaml",
  "toml",
  "diff",
  "text",
];

const langAliases: Record<string, string> = {
  sh: "bash",
  shell: "bash",
  console: "bash",
  env: "bash",
  md: "markdown",
  mdx: "markdown",
  jsx: "jsx",
  javascript: "js",
  typescript: "ts",
  yml: "yaml",
  plaintext: "text",
  plain: "text",
};

let highlighterPromise: Promise<Highlighter> | undefined;

function getHighlighter(): Promise<Highlighter> {
  highlighterPromise ??= createHighlighter({
    themes: ["github-light", "github-dark"],
    langs: shikiLangs,
  });
  return highlighterPromise;
}

/** 把代码块交给 Shiki 高亮；同时支持浅色 / 深色主题。 */
async function highlight(code: string, lang: string): Promise<string> {
  const highlighter = await getHighlighter();
  const normalized = langAliases[lang] ?? lang;
  const language = shikiLangs.includes(normalized) ? normalized : "text";
  return highlighter.codeToHtml(code, {
    lang: language,
    themes: { light: "github-light", dark: "github-dark" },
    defaultColor: false,
  });
}

/** 从 Markdown 文件名推导 URL。规则见 `content/nav.ts` 顶部说明。 */
function fileToHref(sectionId: string, file: string): string {
  const segments = file.split("/");
  if (segments.length !== 2 || segments[0] !== sectionId) {
    throw new Error(`页面 id 必须是 "${sectionId}/<page>" 的形式，收到的是 "${file}"。`);
  }
  const name = segments[1]!;
  if (sectionId === "overview") {
    return name === "index" ? "/docs" : `/docs/${name}`;
  }
  return name === "index" ? `/docs/${sectionId}` : `/docs/${sectionId}/${name}`;
}

/** 读取并校验导航配置，生成侧边栏需要的结构。 */
function buildNavSections(): {
  sections: NavSection[];
  orderedFiles: Array<{ file: string; sectionId: string; href: string }>;
} {
  const orderedFiles: Array<{ file: string; sectionId: string; href: string }> = [];
  const sections: NavSection[] = navigation.map((section) => {
    const groups: NavGroup[] = section.groups.map((group) => ({
      title: group.title,
      pages: group.pages.map((file) => {
        const href = fileToHref(section.id, file);
        orderedFiles.push({ file, sectionId: section.id, href });
        return { href, title: "", description: "" };
      }),
    }));
    return {
      id: section.id,
      title: section.title,
      description: section.description,
      icon: section.icon,
      groups,
    };
  });
  return { sections, orderedFiles };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** 搜索用的纯文本：保留可读内容，去掉标签与实体。 */
function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** 把标题里的 HTML 去掉，得到用于锚点和目录的纯文本。 */
function plainHeading(html: string): string {
  return stripHtml(html);
}

/** 渲染单个 Markdown 文件。 */
async function renderPage(options: {
  file: string;
  href: string;
  sectionId: string;
  sectionTitle: string;
}): Promise<DocPage> {
  const sourcePath = join(contentRoot, `${options.file}.md`);
  let raw: string;
  try {
    raw = await readFile(sourcePath, "utf8");
  } catch {
    throw new Error(`找不到页面文件：${sourcePath}（检查 content/nav.ts）`);
  }

  const { data, content } = matter(raw);
  const title = typeof data.title === "string" ? data.title : undefined;
  if (!title) {
    throw new Error(`${sourcePath} 缺少 frontmatter 的 title。`);
  }
  const description = typeof data.description === "string" ? data.description : "";

  const headings: DocHeading[] = [];
  const slugger = new GithubSlugger();
  const marked = new Marked(
    markedHighlight({
      async: true,
      highlight: (code, lang) => highlight(code, lang),
    }),
  );

  marked.use({
    gfm: true,
    renderer: {
      heading(
        this: { parser: { parseInline: (tokens: Tokens.Heading["tokens"]) => string } },
        token: Tokens.Heading,
      ) {
        // 页面标题由 React 渲染，正文里的 h1 不再重复输出。
        if (token.depth === 1) return "";
        const text = this.parser.parseInline(token.tokens);
        const plain = plainHeading(text);
        const id = slugger.slug(plain);
        if (token.depth === 2 || token.depth === 3) {
          headings.push({ id, text: plain, depth: token.depth });
        }
        return `<h${token.depth} id="${escapeHtml(id)}">${text}<a class="heading-anchor" href="#${escapeHtml(id)}" aria-hidden="true">#</a></h${token.depth}>`;
      },
      link(
        this: { parser: { parseInline: (tokens: Tokens.Link["tokens"]) => string } },
        token: Tokens.Link,
      ) {
        const label = this.parser.parseInline(token.tokens) || escapeHtml(token.text);
        const external = /^https?:\/\//i.test(token.href);
        const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : "";
        const target = external ? ' target="_blank" rel="noreferrer noopener"' : "";
        return `<a href="${escapeHtml(token.href)}"${titleAttr}${target}>${label}</a>`;
      },
    },
  });

  const html = await marked.parse(content, { async: true });
  const text = stripHtml(html);

  return {
    href: options.href,
    file: options.file,
    title,
    description,
    section: options.sectionId,
    sectionTitle: options.sectionTitle,
    html,
    headings,
    text,
  };
}

/** 校验 `content/docs` 下没有未登记的 Markdown 文件。 */
async function assertAllFilesListed(listedFiles: Set<string>): Promise<void> {
  const found: string[] = [];
  for (const section of await readdir(contentRoot, { withFileTypes: true })) {
    if (!section.isDirectory()) continue;
    for (const entry of await readdir(join(contentRoot, section.name), {
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const file = `${section.name}/${entry.name.replace(/\.md$/, "")}`;
      found.push(file);
      if (!listedFiles.has(file)) {
        throw new Error(
          `发现未登记的页面 ${file}。请在 apps/docs/content/nav.ts 中登记它，或删除文件。`,
        );
      }
    }
  }
  for (const file of listedFiles) {
    if (!found.includes(file)) {
      throw new Error(`content/nav.ts 登记了不存在的页面 ${file}。`);
    }
  }
}

/** 生成完整内容数据并写入 `src/generated/docs.json`。 */
export async function generateDocsContent(): Promise<DocsData> {
  const { sections, orderedFiles } = buildNavSections();
  const listedFiles = new Set(orderedFiles.map((item) => item.file));
  await assertAllFilesListed(listedFiles);

  const pages: Record<string, DocPage> = {};
  const pageList: string[] = [];

  for (let index = 0; index < orderedFiles.length; index += 1) {
    const item = orderedFiles[index]!;
    const section = sections.find((value) => value.id === item.sectionId);
    if (!section) {
      throw new Error(`未知分区 ${item.sectionId}（页面 ${item.file}）。`);
    }
    const page = await renderPage({
      file: item.file,
      href: item.href,
      sectionId: item.sectionId,
      sectionTitle: section.title,
    });

    const previous = orderedFiles[index - 1];
    const next = orderedFiles[index + 1];
    if (previous) {
      const previousPage = pages[previous.href];
      if (previousPage) {
        page.prev = { title: previousPage.title, href: previousPage.href };
      }
    }
    pages[item.href] = page;
    pageList.push(item.href);
    void next;
  }

  // 第二遍补 next：第一遍写入时下一页可能还没渲染。
  for (let index = 0; index < pageList.length - 1; index += 1) {
    const current = pages[pageList[index]!]!;
    const next = pages[pageList[index + 1]!]!;
    current.next = { title: next.title, href: next.href };
  }

  // 回填侧边栏里的页面标题 / 描述。
  for (const section of sections) {
    for (const group of section.groups) {
      for (const navPage of group.pages) {
        const page = pages[navPage.href];
        if (!page) continue;
        navPage.title = page.title;
        navPage.description = page.description;
      }
    }
  }

  const snippets: HomeSnippet[] = [];
  for (const snippet of homeSnippets) {
    snippets.push({
      label: snippet.label,
      lang: snippet.lang,
      html: await highlight(snippet.code, snippet.lang),
    });
  }

  const data: DocsData = { sections, pages, pageList, snippets };
  await mkdir(dirname(outputFile), { recursive: true });
  await writeFile(outputFile, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return data;
}

/** 允许直接 `bun scripts/content.ts` 手动生成。 */
if (import.meta.main) {
  await generateDocsContent();
  console.log(`docs content generated: ${outputFile}`);
}
