/** DevTools HTML 注入中间件的回归测试。 */
import { describe, expect, test } from "bun:test";
import handler from "../src/runtime/devtools.ts";

const SCRIPT_URL =
  "https://dashboard-embedded.vultro.app/devtools.js?position=bottom-right";
const HTTP_RESPONSE_BRAND = Symbol.for("h3.HTTPResponse");

/** 模拟 h3 HTTPResponse 类，支持被复制为新的响应描述符。 */
class FakeHTTPResponse {
  [HTTP_RESPONSE_BRAND] = true;
  body: unknown;
  headers: Headers;
  status?: number;
  statusText?: string;

  constructor(
    body: unknown,
    init: {
      status?: number;
      statusText?: string;
      headers?: Headers | Record<string, string>;
    } = {},
  ) {
    this.body = body;
    this.headers = new Headers(init.headers);
    this.status = init.status;
    this.statusText = init.statusText;
  }
}

/** 构造带品牌的 h3 HTTPResponse 并执行中间件。 */
async function runMutable(
  body: unknown,
  headers: Record<string, string> = { "content-type": "text/html" },
) {
  const response = new FakeHTTPResponse(body, { headers });
  const result = await handler({} as never, async () => response as never);
  return { response, result };
}

/** 简化调用：只返回注入后结果的 body。 */
async function inject(html: string, contentType = "text/html") {
  const { result } = await runMutable(html, { "content-type": contentType });
  if (typeof result === "string") return result;
  if (result instanceof Response) return await result.text();
  return (result as { body?: unknown }).body as string;
}

describe("devtools middleware", () => {
  test("在真实 head 结束标签前注入，并忽略脚本字符串和注释", async () => {
    const html = await inject(
      '<html><head><script>const x = "</head>";</script><!-- </head> --></head><body>ok</body></html>',
    );
    expect(html).toContain("devtools.js");
    expect(html.endsWith("</script>\n</head><body>ok</body></html>")).toBe(
      true,
    );
  });

  test("缺少 head 时插到 body 内部，不破坏 doctype", async () => {
    const html = await inject("<!doctype html><p>ok</p>");
    expect(html.startsWith("<!doctype html><p>ok</p>")).toBe(true);
    expect(html.endsWith("</script>\n")).toBe(true);

    const withBody = await inject("<html><body>ok</body></html>");
    expect(withBody).toContain("</script>\n</body>");
  });

  test("跳过 template、nomodule、非 JS type 与 data-src 脚本", async () => {
    const template = `<template><script type="module" src="${SCRIPT_URL}"></script></template>`;
    const templateHtml = await inject(
      `<html><head>${template}</head><body>ok</body></html>`,
    );
    expect((templateHtml.match(/devtools\.js/g) ?? []).length).toBe(2);
    expect(templateHtml.lastIndexOf("devtools.js")).toBeGreaterThan(
      templateHtml.indexOf("</template>"),
    );

    for (const script of [
      `<script nomodule src="${SCRIPT_URL}"></script>`,
      `<script type="application/json" src="${SCRIPT_URL}"></script>`,
      `<script type=" module " src="${SCRIPT_URL}"></script>`,
      `<script type="   " src="${SCRIPT_URL}"></script>`,
      `<script data-src="${SCRIPT_URL}"></script>`,
    ]) {
      const html = await inject(
        `<html><head>${script}</head><body>ok</body></html>`,
      );
      expect((html.match(/devtools\.js/g) ?? []).length).toBe(2);
      expect(html).toContain("</script>\n</head><body>ok</body></html>");
    }

    // U+00A0 不是 HTML 属性分隔空白，data-note&nbsp;src 仍是同一个属性名。
    for (const attrName of ["data-note\u00a0src", "data-note&nbsp;src"]) {
      const nbspAttr = await inject(
        `<html><head><script ${attrName}="${SCRIPT_URL}"></script></head><body>ok</body></html>`,
      );
      expect((nbspAttr.match(/devtools\.js/g) ?? []).length).toBe(2);
    }
  });

  test("type=module 保留去重，空白包裹的 module 不视为可执行", async () => {
    for (const type of ["module", "mod&#117;le"]) {
      const moduleHtml = await inject(
        `<html><head><script type="${type}" src="${SCRIPT_URL}"></script></head><body>ok</body></html>`,
      );
      expect((moduleHtml.match(/devtools\.js/g) ?? []).length).toBe(1);
    }
    const moduleWithNoModule = await inject(
      `<html><head><script type="module" nomodule src="${SCRIPT_URL}"></script></head><body>ok</body></html>`,
    );
    expect((moduleWithNoModule.match(/devtools\.js/g) ?? []).length).toBe(1);
    for (const type of [" module ", "   "]) {
      const html = await inject(
        `<html><head><script type="${type}" src="${SCRIPT_URL}"></script></head><body>ok</body></html>`,
      );
      expect((html.match(/devtools\.js/g) ?? []).length).toBe(2);
    }
  });

  test("支持直接返回 HTML 字符串并清理 h3 暂存响应头", async () => {
    const eventHeaders = new Headers({
      "content-type": "text/html; charset=utf-8",
      "content-length": "10",
      etag: "old",
    });
    const result = await handler(
      {
        req: { url: "http://localhost:3000/" },
        res: { headers: eventHeaders },
      } as never,
      async () => "<html><head></head><body>ok</body></html>",
    );
    expect(typeof result).toBe("string");
    expect(String(result)).toContain(
      'devtools.js?position=bottom-right"></script>\n</head>',
    );
    expect(eventHeaders.get("content-length")).toBeNull();
    expect(eventHeaders.get("etag")).toBeNull();
  });

  test("复制 HTTPResponse 后再注入，并清理副本与 h3 暂存头", async () => {
    const eventHeaders = new Headers({ "content-length": "7", etag: "old" });
    const response = new FakeHTTPResponse(
      "<html><head></head><body>ok</body></html>",
      {
        headers: new Headers({
          "content-type": "text/html",
          "content-length": "7",
          etag: "old",
        }),
      },
    );
    const result = await handler(
      { res: { headers: eventHeaders } } as never,
      async () => response as never,
    );
    expect(result).not.toBe(response);
    expect((result as FakeHTTPResponse).body).toContain("devtools.js");
    expect(
      (result as FakeHTTPResponse).headers.get("content-length"),
    ).toBeNull();
    expect((result as FakeHTTPResponse).headers.get("etag")).toBeNull();
    // 原始共享响应不被修改。
    expect(response.body).toBe("<html><head></head><body>ok</body></html>");
    expect(response.headers.get("content-length")).toBe("7");
    expect(eventHeaders.get("content-length")).toBeNull();
    expect(eventHeaders.get("etag")).toBeNull();
  });

  test("按文档 base 地址解析协议相对和相对脚本地址", async () => {
    const baseUrl = "https://dashboard-embedded.vultro.app/";
    for (const src of [
      "//dashboard-embedded.vultro.app/devtools.js?position=bottom-right",
      "devtools.js?position=bottom-right",
    ]) {
      const html = await inject(
        `<html><head><base href="${baseUrl}"><script type="module" src="${src}"></script></head><body>ok</body></html>`,
      );
      expect((html.match(/devtools\.js/g) ?? []).length).toBe(1);
    }
    const httpBase = await inject(
      `<html><head><base href="http://localhost:3000/"><script type="module" src="//dashboard-embedded.vultro.app/devtools.js?position=bottom-right"></script></head><body>ok</body></html>`,
    );
    expect((httpBase.match(/devtools\.js/g) ?? []).length).toBe(2);

    // 后出现的 base 不应改变前面脚本在浏览器中已使用的地址。
    const baseAfterScript = await handler(
      { req: { url: "http://localhost:3000/" } } as never,
      async () =>
        new FakeHTTPResponse(
          `<html><head><script type="module" src="/devtools.js?position=bottom-right"></script><base href="${baseUrl}"></head><body>ok</body></html>`,
          { headers: new Headers({ "content-type": "text/html" }) },
        ) as never,
    );
    expect(
      ((baseAfterScript as { body: string }).body.match(/devtools\.js/g) ?? [])
        .length,
    ).toBe(2);
  });

  test("双重转义脚本中的 </script> 与 </head> 不提前结束扫描", async () => {
    const html = await inject(
      `<html><head><script>\n<!--\nconst fragment = "<script></script></head>";\n//-->\nwindow.appReady = true;\n</script>\n</head><body></body></html>`,
    );
    expect(html).toContain('const fragment = "<script></script></head>\";');
    expect(html).toContain(`${SCRIPT_URL}"></script>\n</head>`);
    expect(html.indexOf("devtools.js")).toBeGreaterThan(
      html.indexOf("window.appReady"),
    );
  });

  test("命名实体区分大小写并遵守分号规则", async () => {
    const lower = await inject(
      `<html><head><script type="module" src="https&colon;//dashboard-embedded.vultro.app/devtools.js?position=bottom-right"></script></head><body>ok</body></html>`,
    );
    expect((lower.match(/devtools\.js/g) ?? []).length).toBe(1);
    const upper = await inject(
      `<html><head><script type="module" src="https&Colon;//dashboard-embedded.vultro.app/devtools.js?position=bottom-right"></script></head><body>ok</body></html>`,
    );
    expect((upper.match(/devtools\.js/g) ?? []).length).toBe(2);
    const nbsp = await inject(
      `<html><head><script type="module" src="&nbsp;${SCRIPT_URL}"></script></head><body>ok</body></html>`,
    );
    expect((nbsp.match(/devtools\.js/g) ?? []).length).toBe(2);
    const unicodeHyphen = await inject(
      `<html><head><script type="module" src="https://dashboard&hyphen;embedded.vultro.app/devtools.js?position=bottom-right"></script></head><body>ok</body></html>`,
    );
    expect((unicodeHyphen.match(/devtools\.js/g) ?? []).length).toBe(2);
    const tabEntity = await inject(
      `<html><head><script type="module" src="https://dashboard-embedded.vultro.app/dev&Tab;tools.js?position=bottom-right"></script></head><body>ok</body></html>`,
    );
    expect((tabEntity.match(/<script/g) ?? []).length).toBe(1);
    const missingSemicolon = await inject(
      `<html><head><script type="module" src="https&colon//dashboard-embedded.vultro.app/devtools.js?position=bottom-right"></script></head><body>ok</body></html>`,
    );
    expect((missingSemicolon.match(/devtools\.js/g) ?? []).length).toBe(2);
  });

  test("缺少 type 时按 language 判断脚本能否执行", async () => {
    const vbscript = await inject(
      `<html><head><script language="vbscript" src="${SCRIPT_URL}"></script></head><body>ok</body></html>`,
    );
    expect((vbscript.match(/devtools\.js/g) ?? []).length).toBe(2);
    const javascript = await inject(
      `<html><head><script language="JavaScript" src="${SCRIPT_URL}"></script></head><body>ok</body></html>`,
    );
    expect((javascript.match(/devtools\.js/g) ?? []).length).toBe(1);
    const explicitEmpty = await inject(
      `<html><head><script type="" language="vbscript" src="${SCRIPT_URL}"></script></head><body>ok</body></html>`,
    );
    expect((explicitEmpty.match(/devtools\.js/g) ?? []).length).toBe(1);
    const booleanType = await inject(
      `<html><head><script type language="json" src="${SCRIPT_URL}"></script></head><body>ok</body></html>`,
    );
    expect((booleanType.match(/devtools\.js/g) ?? []).length).toBe(1);
    for (const language of ["text/javascript", " javascript "]) {
      const invalidLanguage = await inject(
        `<html><head><script language="${language}" src="${SCRIPT_URL}"></script></head><body>ok</body></html>`,
      );
      expect((invalidLanguage.match(/devtools\.js/g) ?? []).length).toBe(2);
    }
  });

  test("解码 HTML 实体并规范化空白后识别已有脚本", async () => {
    const encoded =
      "  https://dashboard-embedded.vultro.app/devtools.js?position=bottom&#45;right  ";
    const html = await inject(
      `<html><head><script type="module" src="${encoded}"></script></head><body>ok</body></html>`,
    );
    expect((html.match(/devtools\.js/g) ?? []).length).toBe(1);
  });

  test("跳过非 UTF-8 字符集、压缩响应与 UTF-16 字节正文", async () => {
    const latin = await runMutable("<html><body>ok</body></html>", {
      "content-type": "text/html; charset=iso-8859-1",
    });
    expect(latin.response.body).toBe("<html><body>ok</body></html>");
    expect(latin.result).toBe(latin.response);

    const gzip = await runMutable("<html><head></head></html>", {
      "content-type": "text/html",
      "content-encoding": "gzip",
    });
    expect(gzip.response.body).toBe("<html><head></head></html>");
    expect(gzip.result).toBe(gzip.response);

    const utf16 = new Uint8Array([0xff, 0xfe, 0x3c, 0x00, 0x68, 0x00]);
    const binary = await runMutable(utf16, { "content-type": "text/html" });
    expect(binary.response.body).toBe(utf16);
    expect(binary.result).toBe(binary.response);
  });

  test("attachment 下载响应保持原样", async () => {
    const html = "<html><head></head><body>download</body></html>";
    const { response, result } = await runMutable(html, {
      "content-type": "text/html",
      "content-disposition": 'attachment; filename="page.html"',
    });
    expect(result).toBe(response);
    expect(response.body).toBe(html);

    const eventHeaders = new Headers({
      "content-type": "text/html",
      "content-disposition": "attachment",
    });
    const stringResult = await handler(
      { res: { headers: eventHeaders } } as never,
      async () => html,
    );
    expect(stringResult).toBe(html);
  });

  test("按 h3 合并后的有效响应头决定是否注入", async () => {
    const stagedHtml = new Headers({ "content-type": "text/html" });
    const response = new FakeHTTPResponse(
      "<html><head></head><body>ok</body></html>",
      { headers: new Headers() },
    );
    const injected = await handler(
      { res: { headers: stagedHtml } } as never,
      async () => response as never,
    );
    expect(String((injected as FakeHTTPResponse).body)).toContain(
      "devtools.js",
    );
    expect(response.body).toBe("<html><head></head><body>ok</body></html>");

    const stagedText = new Headers({ "content-type": "text/plain" });
    const htmlResponse = new FakeHTTPResponse(
      "<html><head></head><body>ok</body></html>",
      { headers: new Headers({ "content-type": "text/html" }) },
    );
    const untouched = await handler(
      { res: { headers: stagedText } } as never,
      async () => htmlResponse as never,
    );
    expect(untouched).toBe(htmlResponse);
    expect(htmlResponse.body).toBe("<html><head></head><body>ok</body></html>");
  });

  test("UTF-8 BOM 字节正文可注入，普通对象与标准 Response 保持原样", async () => {
    const utf8 = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode("<html><head></head><body>x</body></html>"),
    ]);
    const { result } = await runMutable(utf8, {
      "content-type": "text/html",
    });
    expect(
      String((result as FakeHTTPResponse).body).startsWith("\uFEFF<html>"),
    ).toBe(true);
    expect(String((result as FakeHTTPResponse).body)).toContain("devtools.js");

    const plain = { headers: { source: "api" }, body: "ok" };
    const plainResult = await handler({} as never, async () => plain as never);
    expect(plainResult).toBe(plain);

    const jsonLike = {
      body: "<html><head></head></html>",
      headers: new Headers({ "content-type": "text/html" }),
    };
    const jsonResult = await handler(
      {} as never,
      async () => jsonLike as never,
    );
    expect(jsonResult).toBe(jsonLike);
    expect(jsonLike.body).toBe("<html><head></head></html>");

    const stream = new Response("<html><head></head><body>ok</body></html>", {
      headers: { "content-type": "text/html" },
    });
    const streamResult = await handler({} as never, async () => stream);
    expect(streamResult).toBe(stream);
  });
});
