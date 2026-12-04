/**
 * 文档站内容自检。
 *
 * 这些测试不依赖浏览器：直接读取构建期生成的 `docs.json`，检查导航、URL
 * 与正文里的站内链接，避免新增页面时出现死链或漏登记。
 */

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { navigation } from "../content/nav";
import type { DocsData } from "../content/types";

const data = JSON.parse(
  await readFile(new URL("../src/generated/docs.json", import.meta.url), "utf8"),
) as DocsData;

describe("docs content", () => {
  test("每个导航页面都有对应内容", () => {
    for (const section of navigation) {
      for (const group of section.groups) {
        for (const file of group.pages) {
          const href =
            section.id === "overview"
              ? file === "overview/index"
                ? "/docs"
                : `/docs/${file.split("/")[1]}`
              : file.endsWith("/index")
                ? `/docs/${section.id}`
                : `/docs/${section.id}/${file.split("/")[1]}`;
          expect(data.pages[href], `${file} -> ${href}`).toBeDefined();
        }
      }
    }
  });

  test("页面 URL 不重复且都在 /docs 下", () => {
    expect(new Set(data.pageList).size).toBe(data.pageList.length);
    for (const href of data.pageList) {
      expect(href.startsWith("/docs")).toBe(true);
    }
  });

  test("正文内部链接都能解析", () => {
    for (const page of Object.values(data.pages)) {
      for (const match of page.html.matchAll(/href="(\/[^"]*)"/g)) {
        const raw = match[1]!;
        if (raw.startsWith("//") || raw.startsWith("/_")) continue;
        const path = raw.split("#")[0]!.replace(/\/+$/, "") || "/";
        if (path === "/") continue;
        expect(
          data.pages[path] ?? (path === "/docs" ? data.pages["/docs"] : undefined),
          `${page.href} 链接到不存在的 ${path}`,
        ).toBeDefined();
      }
    }
  });

  test("每个页面都有标题与描述", () => {
    for (const page of Object.values(data.pages)) {
      expect(page.title.length).toBeGreaterThan(0);
      expect(page.description.length).toBeGreaterThan(0);
      expect(page.html.length).toBeGreaterThan(0);
    }
  });
});
