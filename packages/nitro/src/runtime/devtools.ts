/** 开发环境向 HTML 注入托管 DevTools 脚本，生产构建不会包含此中间件。 */
import { defineMiddleware } from "nitro";

/** 托管在 Cloudflare 上的 DevTools 单文件脚本地址。 */
export const DEVTOOLS_SCRIPT_URL =
  "https://dashboard-embedded.vultro.app/devtools.js?position=bottom-right";

const DEVTOOLS_SCRIPT_TAG = `<script type="module" src="${DEVTOOLS_SCRIPT_URL}"></script>`;

/** 在 </head> 前插入 DevTools 脚本；已有脚本时不重复注入。 */
function injectDevtools(html: string): string {
  if (html.includes(DEVTOOLS_SCRIPT_URL) || html.includes("/devtools.js"))
    return html;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${DEVTOOLS_SCRIPT_TAG}\n</head>`);
  }
  return `${DEVTOOLS_SCRIPT_TAG}\n${html}`;
}

/** h3 的 HTTPResponse：body/headers 可直接修改，无需重新包一层 Response。 */
interface MutableHttpResponse {
  body?: unknown;
  headers: Headers;
}

/** 判断 next() 返回值是否是 h3 的 HTTPResponse 形状。 */
function isMutableHttpResponse(value: unknown): value is MutableHttpResponse {
  if (!value || typeof value !== "object" || value instanceof Response)
    return false;
  const candidate = value as { body?: unknown; headers?: unknown };
  return typeof candidate.headers === "object" && candidate.headers !== null;
}

/** 读取文本响应体；只处理字符串与 UTF-8 字节，其余保持原样。 */
function readHtmlBody(body: unknown): string | null {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return null;
}

export default defineMiddleware(async (_event, next) => {
  const result = await next();

  // 1) h3 HTTPResponse（Nitro 渲染器 / defineHandler 返回的常见形态）：原地修改 body。
  if (isMutableHttpResponse(result)) {
    const contentType = result.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/html")) return result;
    const html = readHtmlBody(result.body);
    if (html === null) return result;
    const injected = injectDevtools(html);
    if (injected === html) return result;
    result.body = injected;
    result.headers.delete("content-length");
    result.headers.delete("content-encoding");
    result.headers.delete("etag");
    return result;
  }

  // 2) 标准 Response：复制内容与响应头后返回新 Response。
  if (!(result instanceof Response)) return result;
  const contentType = result.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("text/html") || !result.body) return result;
  const html = await result.text();
  const injected = injectDevtools(html);
  if (injected === html) return new Response(html, result);

  const headers = new Headers(result.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("etag");
  return new Response(injected, {
    status: result.status,
    statusText: result.statusText,
    headers,
  });
});
