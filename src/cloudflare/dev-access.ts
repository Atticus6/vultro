/** 判断 Convex HTTP 和 WebSocket 是否可使用本地开发权限。 */

/** 允许连接本地部署的托管页面来源。 */
export const devDashboardOrigin = "https://dashboard-embedded.vultro.app";
const convexDashboardOrigin = "https://dashboard-embedded.convex.dev";

function isLoopbackIP(address: string | undefined) {
  const ip = address?.toLowerCase().replace(/^::ffff:/, "");
  return Boolean(ip && /^(?:127(?:\.\d{1,3}){3}|::1)$/.test(ip));
}

function isLoopbackURL(url: URL | null) {
  return Boolean(
    url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname),
  );
}

/**
 * 仅开发构建接纳回环连接。浏览器跨站请求必须来自本机或指定的 Dashboard。
 *
 * 反向代理可能让后端看到的 peer 地址是本机回环，因此 `x-forwarded-for`
 * 只能用来收紧权限（转发链里出现非回环地址就拒绝），绝不能凭它授予本地权限。
 */
export function isLocalDevRequest(
  request: Request,
  address: string | undefined,
  development = (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env
    ?.DEV === true,
) {
  if (!development || !isLoopbackIP(address)) return false;
  if (!isLoopbackURL(URL.parse(request.url))) return false;

  // 反向代理可能让后端看到回环地址。转发链可以收紧权限，不能作为可信来源授予权限。
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded && !forwarded.split(",").every((ip) => isLoopbackIP(ip.trim())))
    return false;

  const origin = request.headers.get("origin");
  if (origin) {
    // 官方嵌入面板同样需要通过 WebSocket 的 Admin 握手访问本地系统函数。
    return (
      origin === devDashboardOrigin ||
      origin === convexDashboardOrigin ||
      isLoopbackURL(URL.parse(origin))
    );
  }
  return request.headers.get("sec-fetch-site") !== "cross-site";
}
