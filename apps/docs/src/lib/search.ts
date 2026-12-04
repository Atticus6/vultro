/**
 * 客户端搜索。
 *
 * 文档站是纯静态的，没有搜索接口。构建期已经把每页的纯文本写进
 * `docs.json`，所以这里做内存过滤即可：中文用子串匹配，英文额外做
 * 小写与分词处理。
 */

import type { DocHeading, DocPage } from "../../content/types";

export interface SearchHit {
  page: DocPage;
  score: number;
  snippet: string;
  heading?: DocHeading;
}

function termsOf(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.trim())
    .filter(Boolean);
}

function snippetAround(text: string, term: string, radius = 56): string {
  const index = text.toLowerCase().indexOf(term);
  if (index < 0) return text.slice(0, radius * 2);
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + term.length + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

/**
 * 在全部页面里搜索。
 *
 * 排序优先级：标题 > 描述 > 小标题 > 正文。同一页只返回一次，命中越多的
 * 查询词得分越高。结果数量默认限制为 12，避免弹窗里出现过长列表。
 */
export function searchDocs(pages: DocPage[], query: string, limit = 12): SearchHit[] {
  const terms = termsOf(query);
  if (terms.length === 0) return [];

  const hits: SearchHit[] = [];

  for (const page of pages) {
    const title = page.title.toLowerCase();
    const description = page.description.toLowerCase();
    const text = page.text.toLowerCase();
    const headings = page.headings.map((heading) => ({
      ...heading,
      lower: heading.text.toLowerCase(),
    }));

    let score = 0;
    let matchedTerm: string | undefined;
    let matchedHeading: DocHeading | undefined;

    for (const term of terms) {
      let termScore = 0;
      if (title.includes(term)) termScore += 100;
      if (description.includes(term)) termScore += 40;
      const heading = headings.find((item) => item.lower.includes(term));
      if (heading) {
        termScore += 30;
        matchedHeading ??= heading;
      }
      if (text.includes(term)) termScore += 10;
      if (termScore > 0) {
        matchedTerm ??= term;
        score += termScore;
      } else {
        // 任一词没命中就要求所有词都命中，避免结果过于发散。
        score = 0;
        break;
      }
    }

    if (score === 0) continue;

    const snippet = matchedTerm
      ? snippetAround(page.text, matchedTerm)
      : page.description || page.text.slice(0, 120);

    hits.push({ page, score, snippet, heading: matchedHeading });
  }

  return hits
    .sort((a, b) => b.score - a.score || a.page.title.localeCompare(b.page.title))
    .slice(0, limit);
}

/** 把命中的查询词拆成可高亮的片段，供 React 渲染 `<mark>`。 */
export function splitHighlight(
  text: string,
  query: string,
): Array<{
  text: string;
  match: boolean;
}> {
  const terms = termsOf(query);
  if (terms.length === 0) return [{ text, match: false }];

  const pattern = new RegExp(
    `(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
    "gi",
  );
  return text
    .split(pattern)
    .filter((part) => part.length > 0)
    .map((part) => ({
      text: part,
      match: terms.some((term) => part.toLowerCase() === term),
    }));
}
