/** 开发环境向 HTML 注入托管 DevTools 脚本，生产构建不会包含此中间件。 */
import { defineMiddleware } from "nitro";

/** 托管在 Cloudflare 上的 DevTools 单文件脚本地址。 */
export const DEVTOOLS_SCRIPT_URL =
  "https://dashboard-embedded.vultro.app/devtools.js?position=bottom-right";

const DEVTOOLS_SCRIPT_TAG = `<script type="module" src="${DEVTOOLS_SCRIPT_URL}"></script>`;

/** 规范化后的目标脚本地址，用于识别已有脚本的去重。 */
const NORMALIZED_DEVTOOLS_SCRIPT_URL = new URL(DEVTOOLS_SCRIPT_URL).href;

/** 这些元素的内部是原始文本，扫描标签时需要跳过其中的 </head> 等字符串。 */
const RAW_TEXT_ELEMENTS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "plaintext",
  "noscript",
]);

/** 可执行的 JavaScript MIME 类型（不含 module，module 单独判断）。 */
const JAVASCRIPT_MIME_TYPES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);

/** 规范允许省略分号的历史命名实体（本模块实际会用到的条目）。 */
const LEGACY_NAMED_ENTITIES = new Set(["amp", "gt", "lt", "nbsp", "quot"]);

/** 常见 HTML 命名实体，用于还原属性值中的等价写法。 */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  colon: ":",
  equals: "=",
  excl: "!",
  gt: ">",
  hyphen: "\u2010",
  lt: "<",
  NewLine: "\n",
  nbsp: "\u00a0",
  num: "#",
  percnt: "%",
  period: ".",
  plus: "+",
  quest: "?",
  quot: '"',
  semi: ";",
  sol: "/",
  Tab: "\t",
};

/** 解码 HTML 字符引用（十进制、十六进制和常见命名实体）。 */
function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-f]+);?|#([0-9]+);?|([a-z][a-z0-9]*)(;?))/gi,
    (
      match,
      hex: string | undefined,
      decimal: string | undefined,
      name: string | undefined,
      semicolon: string | undefined,
    ) => {
      if (hex !== undefined) {
        const codePoint = Number.parseInt(hex, 16);
        return Number.isFinite(codePoint) &&
          codePoint > 0 &&
          codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : match;
      }
      if (decimal !== undefined) {
        const codePoint = Number.parseInt(decimal, 10);
        return Number.isFinite(codePoint) &&
          codePoint > 0 &&
          codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : match;
      }
      if (name === undefined) return match;
      // 仅历史命名实体允许省略分号；&colon 没有分号时必须原样保留。
      if (!semicolon && !LEGACY_NAMED_ENTITIES.has(name)) return match;
      // HTML 命名实体区分大小写，例如 &Colon; 不是冒号，只有小写 &colon; 才是。
      return NAMED_ENTITIES[name] ?? match;
    },
  );
}

/** 按文档基准地址与浏览器 URL 规则解码并规范化脚本地址；无法解析时返回 undefined。 */
function normalizeUrl(value: string, baseUrl: string): string | undefined {
  try {
    // URL 解析器自行去除规范允许的首尾控制字符/空格，但不删除 U+00A0 等字符。
    return new URL(decodeHtmlEntities(value), baseUrl).href;
  } catch {
    return undefined;
  }
}

/** 找到开始标签的结束位置，跳过引号内的 >。 */
function findTagEnd(html: string, start: number): number {
  let quote: string | undefined;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ">") return index + 1;
  }
  return -1;
}

/** 判断指定位置是否是完整标签名（ASCII 不区分大小写）且后跟标签边界。 */
function matchesTagName(html: string, index: number, name: string): boolean {
  if (html.slice(index, index + name.length).toLowerCase() !== name) {
    return false;
  }
  const next = html[index + name.length];
  return next === undefined || /[\t\n\f\r />]/.test(next);
}

/** 按 HTML script data 状态识别脚本真正结束标签，跳过双重转义内容中的 </script>。 */
function findScriptDataEnd(html: string, start: number): number {
  let index = start;
  let state: "data" | "escaped" | "double" = "data";
  while (index < html.length) {
    if (state === "data") {
      if (html.startsWith("<!--", index)) {
        state = "escaped";
        index += 4;
        continue;
      }
      if (
        html[index] === "<" &&
        html[index + 1] === "/" &&
        matchesTagName(html, index + 2, "script")
      ) {
        return findTagEnd(html, index + 2);
      }
      index += 1;
      continue;
    }
    if (state === "escaped") {
      if (html.startsWith("-->", index)) {
        state = "data";
        index += 3;
        continue;
      }
      if (html[index] === "<") {
        if (
          html[index + 1] === "/" &&
          matchesTagName(html, index + 2, "script")
        ) {
          return findTagEnd(html, index + 2);
        }
        if (matchesTagName(html, index + 1, "script")) {
          state = "double";
          index += 1 + "script".length;
          continue;
        }
      }
      index += 1;
      continue;
    }
    if (html.startsWith("-->", index)) {
      state = "data";
      index += 3;
      continue;
    }
    if (
      html[index] === "<" &&
      html[index + 1] === "/" &&
      matchesTagName(html, index + 2, "script")
    ) {
      state = "escaped";
      index += 2 + "script".length;
      continue;
    }
    index += 1;
  }
  return -1;
}

/** 查找原始文本元素的结束标签位置；脚本按 script data 状态机处理。 */
function findRawTextEnd(html: string, name: string, start: number): number {
  if (name === "script") return findScriptDataEnd(html, start);
  let index = start;
  while (index < html.length) {
    const candidate = html.indexOf("</", index);
    if (candidate === -1) return -1;
    if (matchesTagName(html, candidate + 2, name)) {
      return findTagEnd(html, candidate + 2);
    }
    index = candidate + 2;
  }
  return -1;
}

/** 解析开始标签的属性，保留布尔属性并跳过其他属性的引号内容。 */
function parseTagAttributes(
  tagText: string,
): Array<{ name: string; value?: string }> {
  const attributes: Array<{ name: string; value?: string }> = [];
  const tagName = /^<[^\t\n\f\r />]+/.exec(tagText);
  let index = tagName ? tagName[0].length : 1;
  const length = tagText.length;
  while (index < length) {
    while (index < length && /[\t\n\f\r /]/.test(tagText[index] ?? "")) {
      index += 1;
    }
    if (index >= length || tagText[index] === ">") break;
    const nameStart = index;
    while (index < length && !/[\t\n\f\r =/>]/.test(tagText[index] ?? "")) {
      index += 1;
    }
    const name = tagText.slice(nameStart, index).toLowerCase();
    while (index < length && /[\t\n\f\r ]/.test(tagText[index] ?? "")) {
      index += 1;
    }
    if (tagText[index] !== "=") {
      // 存在但未显式赋值的属性值为空字符串，与缺失属性区分开。
      attributes.push({ name, value: "" });
      continue;
    }
    index += 1;
    while (index < length && /[\t\n\f\r ]/.test(tagText[index] ?? "")) {
      index += 1;
    }
    let value = "";
    const quote = tagText[index];
    if (quote === '"' || quote === "'") {
      index += 1;
      const valueStart = index;
      while (index < length && tagText[index] !== quote) index += 1;
      value = tagText.slice(valueStart, index);
      if (tagText[index] === quote) index += 1;
    } else {
      const valueStart = index;
      while (index < length && !/[\t\n\f\r >]/.test(tagText[index] ?? "")) {
        index += 1;
      }
      value = tagText.slice(valueStart, index);
    }
    attributes.push({ name, value });
  }
  return attributes;
}

/** 读取属性值；不存在时返回 undefined。 */
function attributeValue(
  attributes: Array<{ name: string; value?: string }>,
  name: string,
): string | undefined {
  return attributes.find((attribute) => attribute.name === name)?.value;
}

/** 判断脚本元素是否为可执行脚本（排除经典脚本的 nomodule 与不可执行 type）。 */
function isExecutableScript(
  attributes: Array<{ name: string; value?: string }>,
): boolean {
  const rawType = attributeValue(attributes, "type");
  let decodedType =
    rawType === undefined ? undefined : decodeHtmlEntities(rawType);
  let fromLanguage = false;
  // 缺少 type 时按 HTML 规则用非空 language 原值加 text/ 前缀；显式空 type 仍按经典脚本处理。
  if (rawType === undefined) {
    const rawLanguage = attributeValue(attributes, "language");
    if (rawLanguage !== undefined) {
      const language = decodeHtmlEntities(rawLanguage);
      if (language.length > 0) {
        decodedType = `text/${language}`;
        fromLanguage = true;
      }
    }
  }
  // 模块脚本的 module 关键字不忽略空白，但需要先按 HTML 规则解码实体。
  if (decodedType !== undefined && decodedType.toLowerCase() === "module") {
    return true;
  }
  // nomodule 只对经典脚本生效；模块脚本即使带 nomodule 仍会执行。
  if (attributes.some((attribute) => attribute.name === "nomodule")) {
    return false;
  }
  if (decodedType === undefined || decodedType === "") return true;
  const classicType = fromLanguage
    ? decodedType.toLowerCase()
    : decodedType.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "").toLowerCase();
  return classicType.length > 0 && JAVASCRIPT_MIME_TYPES.has(classicType);
}

/**
 * 查找当前活动文档中的结束标签位置。
 *
 * 忽略注释、声明、template 内部内容以及 script/style 等原始文本，避免把脚本
 * 字符串或模板片段中的 </head> 误当真实标签。
 */
function findClosingTag(
  html: string,
  tagName: string,
  options: { stopAtTemplate?: boolean } = {},
): number {
  const target = tagName.toLowerCase();
  let templateDepth = 0;
  let index = 0;
  while (index < html.length) {
    const start = html.indexOf("<", index);
    if (start === -1) return -1;
    if (html.startsWith("<!--", start)) {
      const commentEnd = html.indexOf("-->", start + 4);
      index = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }
    if (html[start + 1] === "!" || html[start + 1] === "?") {
      const declarationEnd = findTagEnd(html, start + 2);
      index = declarationEnd === -1 ? html.length : declarationEnd;
      continue;
    }
    if (html[start + 1] === "/") {
      const match = /^<\/([a-zA-Z][^\t\n\f\r />]*)/.exec(html.slice(start));
      if (!match) {
        index = start + 2;
        continue;
      }
      const tagEnd = findTagEnd(html, start + 2);
      const name = match[1]?.toLowerCase() ?? "";
      if (name === "template" && templateDepth > 0) templateDepth -= 1;
      if (templateDepth === 0 && name === target) return start;
      index = tagEnd === -1 ? html.length : tagEnd;
      continue;
    }
    const match = /^<([a-zA-Z][^\t\n\f\r />]*)/.exec(html.slice(start));
    if (!match) {
      index = start + 1;
      continue;
    }
    const tagEnd = findTagEnd(html, start + 1);
    if (tagEnd === -1) return -1;
    const name = match[1]?.toLowerCase() ?? "";
    index = tagEnd;
    if (name === "template") {
      templateDepth += 1;
      continue;
    }
    if (RAW_TEXT_ELEMENTS.has(name)) {
      const closeEnd = findRawTextEnd(html, name, index);
      if (closeEnd === -1) return -1;
      index = closeEnd;
    }
  }
  return -1;
}

/** 计算扫描起始的文档基准地址：优先使用请求 URL。 */
function initialDocumentBaseUrl(requestUrl: string | undefined): string {
  return requestUrl ?? `${new URL(NORMALIZED_DEVTOOLS_SCRIPT_URL).origin}/`;
}

/** 检查活动文档中是否存在真正加载 DevTools 的可执行脚本。 */
function hasDevtoolsScript(html: string, baseUrl: string): boolean {
  let currentBaseUrl = baseUrl;
  let baseApplied = false;
  let templateDepth = 0;
  let index = 0;
  while (index < html.length) {
    const start = html.indexOf("<", index);
    if (start === -1) return false;
    if (html.startsWith("<!--", start)) {
      const commentEnd = html.indexOf("-->", start + 4);
      index = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }
    if (html[start + 1] === "!" || html[start + 1] === "?") {
      const declarationEnd = findTagEnd(html, start + 2);
      index = declarationEnd === -1 ? html.length : declarationEnd;
      continue;
    }
    if (html[start + 1] === "/") {
      const match = /^<\/([a-zA-Z][^\t\n\f\r />]*)/.exec(html.slice(start));
      const tagEnd = findTagEnd(html, start + 2);
      if (
        match &&
        match[1]?.toLowerCase() === "template" &&
        templateDepth > 0
      ) {
        templateDepth -= 1;
      }
      index = tagEnd === -1 ? html.length : tagEnd;
      continue;
    }
    const match = /^<([a-zA-Z][^\t\n\f\r />]*)/.exec(html.slice(start));
    if (!match) {
      index = start + 1;
      continue;
    }
    const tagEnd = findTagEnd(html, start + 1);
    if (tagEnd === -1) return false;
    const name = match[1]?.toLowerCase() ?? "";
    if (name === "template") templateDepth += 1;
    if (name === "base" && templateDepth === 0 && !baseApplied) {
      const attributes = parseTagAttributes(html.slice(start, tagEnd));
      const href = attributeValue(attributes, "href");
      if (href !== undefined) {
        try {
          // 文档基准只取第一个有效 base[href]，只影响其后的脚本标签。
          currentBaseUrl = new URL(decodeHtmlEntities(href), currentBaseUrl)
            .href;
          baseApplied = true;
        } catch {
          // 无法解析的 base 保持原基准地址。
        }
      }
    }
    if (name === "script" && templateDepth === 0) {
      const attributes = parseTagAttributes(html.slice(start, tagEnd));
      const src = attributeValue(attributes, "src");
      if (
        src !== undefined &&
        normalizeUrl(src, currentBaseUrl) === NORMALIZED_DEVTOOLS_SCRIPT_URL &&
        isExecutableScript(attributes)
      ) {
        return true;
      }
    }
    index = tagEnd;
    if (RAW_TEXT_ELEMENTS.has(name)) {
      const closeEnd = findRawTextEnd(html, name, index);
      if (closeEnd === -1) return false;
      index = closeEnd;
    }
  }
  return false;
}

/** 在 </head> 前插入 DevTools 脚本；缺少 head 时插到文档内部，已有可执行脚本时不重复注入。 */
function injectDevtools(html: string, requestUrl: string | undefined): string {
  if (hasDevtoolsScript(html, initialDocumentBaseUrl(requestUrl))) return html;
  for (const tag of ["head", "body", "html"]) {
    const index = findClosingTag(html, tag);
    if (index !== -1) {
      return `${html.slice(0, index)}${DEVTOOLS_SCRIPT_TAG}\n${html.slice(index)}`;
    }
  }
  // 没有显式结束标签时放在文档末尾，避免跑到 <!doctype> 前触发怪异模式。
  const suffix = html.endsWith("\n") ? "" : "\n";
  return `${html}${suffix}${DEVTOOLS_SCRIPT_TAG}\n`;
}

/** h3 的 HTTPResponse：body/headers 可直接修改，无需重新包一层 Response。 */
interface MutableHttpResponse {
  body?: unknown;
  headers: Headers;
  status?: number;
  statusText?: string;
}

/** h3 在 HTTPResponse 原型上写入的响应身份品牌，用于区分普通 JSON 对象。 */
const H3_HTTP_RESPONSE_BRAND = Symbol.for("h3.HTTPResponse");

/** 判断 next() 返回值是否是真正的 h3 HTTPResponse 且可原地修改。 */
function isMutableHttpResponse(value: unknown): value is MutableHttpResponse {
  if (!value || typeof value !== "object" || value instanceof Response)
    return false;
  const candidate = value as {
    body?: unknown;
    headers?: unknown;
    [H3_HTTP_RESPONSE_BRAND]?: unknown;
  };
  if (candidate[H3_HTTP_RESPONSE_BRAND] !== true) return false;
  const headers = candidate.headers as Partial<Headers> | null | undefined;
  return (
    typeof headers === "object" &&
    headers !== null &&
    typeof headers.get === "function" &&
    typeof headers.delete === "function"
  );
}

/** 判断 Content-Disposition 是否为附件下载；附件正文不应被注入修改。 */
function isAttachmentDisposition(value: string | null | undefined): boolean {
  return Boolean(value && /^attachment(?:\s*;|$)/i.test(value.trim()));
}

/** 判断内容编码是否仍为非 identity；压缩响应不能直接按 UTF-8 注入。 */
function isEncodedValue(value: string | null | undefined): boolean {
  const encoding = value?.trim().toLowerCase();
  return Boolean(encoding && encoding !== "identity");
}

/** 判断响应是否仍带有非 identity 的内容编码。 */
function isEncodedResponse(headers: Headers): boolean {
  return isEncodedValue(headers.get("content-encoding"));
}

/** 仅支持 UTF-8 或未声明字符集的 HTML，避免把其它编码正文按 UTF-8 解码损坏。 */
function isUtf8Html(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim();
  if (mediaType !== "text/html") return false;
  const match = /;[ \t]*charset[ \t]*=[ \t]*"?([^"; \t]+)/i.exec(contentType);
  if (!match) return true;
  const charset = match[1]?.toLowerCase();
  return (
    charset === "utf-8" || charset === "utf8" || charset === "unicode-1-1-utf-8"
  );
}

/** 读取文本响应体；确认是 UTF-8 才解码，UTF-16 BOM 或非法字节保持原样。 */
function readHtmlBody(body: unknown): string | null {
  if (typeof body === "string") return body;
  if (!(body instanceof Uint8Array)) return null;
  // UTF-16LE / UTF-16BE BOM 会让浏览器按 UTF-16 解析，不能按 UTF-8 破坏正文。
  if (
    (body[0] === 0xff && body[1] === 0xfe) ||
    (body[0] === 0xfe && body[1] === 0xff)
  ) {
    return null;
  }
  try {
    // ignoreBOM 保留开头 U+FEFF，避免仅靠 UTF-8 BOM 声明编码的页面丢失编码标记。
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      body,
    );
  } catch {
    return null;
  }
}

/** 清理正文变化后失效的长度、编码与 ETag 响应头；可同时处理 h3 暂存头。 */
function clearBodyHeaders(...headerSets: Array<Headers | undefined>): void {
  for (const headers of headerSets) {
    if (!headers) continue;
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.delete("etag");
  }
}

/** h3 事件中本中间件需要用到的请求 URL 与暂存响应头。 */
interface DevtoolsEventLike {
  req?: { url?: string };
  res?: { headers?: Headers };
}

export default defineMiddleware(async (_event, next) => {
  const event = _event as DevtoolsEventLike;
  const eventHeaders = event.res?.headers;
  const result = await next();

  // handler 直接返回字符串时，h3 会在中间件结束后才转换响应；读取暂存响应头判断类型。
  if (typeof result === "string") {
    const contentType = eventHeaders?.get("content-type")?.toLowerCase() ?? "";
    if (
      !isUtf8Html(contentType) ||
      !eventHeaders ||
      isEncodedResponse(eventHeaders) ||
      isAttachmentDisposition(eventHeaders.get("content-disposition"))
    ) {
      return result;
    }
    const injected = injectDevtools(result, event.req?.url);
    if (injected === result) return result;
    clearBodyHeaders(eventHeaders);
    return injected;
  }

  // 开发工具只注入 h3 可原地修改的渲染响应；标准 Response 的正文可能是流式
  // HTML，读取全文会破坏流式交付，因此保持原样（含压缩/非 UTF-8 内容）。
  if (!isMutableHttpResponse(result)) return result;

  // h3 最终响应头里暂存头覆盖 HTTPResponse 自身同名头，按合并结果决定是否注入。
  const effectiveHeader = (name: string): string | null =>
    eventHeaders?.has(name) ? eventHeaders.get(name) : result.headers.get(name);
  const contentType = (effectiveHeader("content-type") ?? "").toLowerCase();
  if (
    !isUtf8Html(contentType) ||
    isEncodedValue(effectiveHeader("content-encoding")) ||
    isAttachmentDisposition(effectiveHeader("content-disposition"))
  ) {
    return result;
  }
  const html = readHtmlBody(result.body);
  if (html === null) return result;
  const injected = injectDevtools(html, event.req?.url);
  if (injected === html) return result;

  // 不修改 handler 返回的 HTTPResponse（可能被共享/缓存）：复制响应描述符与响应头。
  const headers = new Headers(result.headers);
  clearBodyHeaders(headers, eventHeaders);
  const ResponseDescriptor: unknown = (
    result as unknown as {
      constructor: new (
        body: unknown,
        init?: {
          status?: number;
          statusText?: string;
          headers?: Headers | Record<string, string>;
        },
      ) => MutableHttpResponse;
    }
  ).constructor;
  if (
    ResponseDescriptor === Object ||
    typeof ResponseDescriptor !== "function"
  ) {
    return new Response(injected, {
      status: result.status,
      statusText: result.statusText,
      headers,
    });
  }
  const Descriptor = ResponseDescriptor as new (
    body: unknown,
    init?: {
      status?: number;
      statusText?: string;
      headers?: Headers | Record<string, string>;
    },
  ) => MutableHttpResponse;
  return new Descriptor(injected, {
    status: result.status,
    statusText: result.statusText,
    headers,
  });
});
