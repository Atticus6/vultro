/** Vite、Worker 和浏览器共用的挂载规则；路径参数只能占用完整的 URL 段。 */

/** 已匹配请求的实际挂载路径以及用于选取实例的参数。 */
export interface VultroPathMatch {
  prefix: string;
  params: Record<string, string>;
}

const parameterName = /^:[A-Za-z_][A-Za-z0-9_]*$/;
const parameterValue = /^[A-Za-z0-9_-][A-Za-z0-9._~-]*$/;

/** 解析模板，拒绝可选、通配或重复参数，保证请求、URL 和 DO 名称采用同一套规则。 */
export function parsePrefix(prefix: string): string[] {
  const names = new Set<string>();
  for (const segment of prefix.split("/")) {
    if (!/[:*?#]/.test(segment)) continue;
    if (!parameterName.test(segment) || names.has(segment.slice(1))) {
      throw new Error(`Invalid Vultro prefix segment: ${segment}`);
    }
    names.add(segment.slice(1));
  }
  return [...names];
}

/** 匹配实际 URL 的挂载前缀；不匹配时可由宿主继续处理。 */
export function matchPrefix(
  template: string,
  pathname: string,
): VultroPathMatch | undefined {
  const segments = template ? template.slice(1).split("/") : [];
  const path = pathname.slice(1).split("/");
  const params: Record<string, string> = Object.create(null);
  for (const [index, segment] of segments.entries()) {
    const value = path[index];
    if (segment.startsWith(":")) {
      if (!value || !parameterValue.test(value)) return undefined;
      params[segment.slice(1)] = value;
    } else if (segment !== value) {
      return undefined;
    }
  }
  return {
    prefix: segments.length
      ? `/${path.slice(0, segments.length).join("/")}`
      : "",
    params,
  };
}

/** 用必填参数生成可交给 Convex 客户端的地址，保留绝对 URL 的协议和域名。 */
export function fillPrefix(
  template: string,
  params: Record<string, string>,
  required: string[],
): string {
  for (const name of required) {
    const value = params?.[name];
    if (typeof value !== "string" || !parameterValue.test(value)) {
      throw new Error(`Missing or invalid Vultro path parameter: ${name}`);
    }
  }
  // 只替换完整路径段，不能把 URL 的端口当成参数。
  return template.replace(
    /\/:([A-Za-z_][A-Za-z0-9_]*)(?=\/|$)/g,
    (_segment, name: string) => {
      const value = params?.[name];
      if (typeof value !== "string" || !parameterValue.test(value)) {
        throw new Error(`Missing or invalid Vultro path parameter: ${name}`);
      }
      return `/${value}`;
    },
  );
}

/** 路径参数就是实例命名空间；保留静态单例和旧版显式命名的实例。 */
export function objectName(
  namespace: string | undefined,
  params: Record<string, string>,
): string {
  if (namespace) return JSON.stringify([namespace, params]);
  // 保留 server 给静态部署，避免 /convex/server 撞到旧实例。
  return Object.keys(params).length === 0 ? "server" : JSON.stringify(params);
}
