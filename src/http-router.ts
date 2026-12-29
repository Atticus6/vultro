/** Vultro 内部的轻量 HTTP 路由器；通过 Web 标准 Request / Response 连接运行时。 */

/** 路由处理器使用的请求视图与宿主传入的环境。 */
export interface HttpRouteContext<Env> {
  /** 原始请求及路由匹配所需的信息；请求体沿用原始流。 */
  req: {
    raw: Request;
    path: string;
    url: string;
    method: string;
    header(name: string): string | undefined;
    json(): Promise<unknown>;
  };
  /** 由宿主注入的环境，不从请求头推断。 */
  env: Env;
}

type RouteHandler<Env> = (
  context: HttpRouteContext<Env>,
) => Response | Promise<Response>;
type Middleware<Env> = (
  context: HttpRouteContext<Env>,
  next: () => Promise<Response>,
) => Response | Promise<Response>;

/** 允许经过编码的普通路径字符，但保留编码后的分隔符和百分号，避免重复解码。 */
function requestPath(url: string): string {
  const path = new URL(url).pathname;
  return path.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
    try {
      return decodeURI(encoded.replace(/%25/g, "%2525"));
    } catch {
      // 非法 UTF-8 交给具体路由决定如何响应，不阻断匹配其他路径段。
      return encoded;
    }
  });
}

/** 仅支持当前 HTTP API 用到的精确路径、尾部通配符和全局中间件。 */
export class HttpRouter<Env> {
  private readonly routes: Array<{
    method: string | undefined;
    matches: (path: string) => boolean;
    handle: Middleware<Env>;
  }> = [];

  /** 注册 GET 路由；HEAD 也使用同一处理器，但不会返回正文。 */
  get(path: string, handler: RouteHandler<Env>): void {
    this.add(path, handler, "GET");
  }

  /** 注册 POST 路由。 */
  post(path: string, handler: RouteHandler<Env>): void {
    this.add(path, handler, "POST");
  }

  /** 注册不限方法的路由。 */
  all(path: string, handler: RouteHandler<Env>): void {
    this.add(path, handler);
  }

  /** 按注册顺序执行中间件；直接返回响应会跳过后续路由。 */
  use(handler: Middleware<Env>): void {
    this.routes.push({
      method: undefined,
      matches: () => true,
      handle: handler,
    });
  }

  private add(path: string, handle: RouteHandler<Env>, method?: string): void {
    const wildcard = path.endsWith("/*") ? path.slice(0, -2) : undefined;
    this.routes.push({
      method,
      matches:
        wildcard === undefined
          ? (pathname) => pathname === path
          : (pathname) =>
              pathname === wildcard || pathname.startsWith(`${wildcard}/`),
      handle,
    });
  }

  /** 分派请求；未匹配返回 404，处理器意外抛错时返回 500。 */
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = requestPath(request.url);
    const method = request.method === "HEAD" ? "GET" : request.method;
    const context: HttpRouteContext<Env> = {
      req: {
        raw: request,
        path,
        url: request.url,
        method: request.method,
        header: (name) => request.headers.get(name) ?? undefined,
        json: () => request.json(),
      },
      env,
    };
    const dispatch = async (start: number): Promise<Response> => {
      for (let index = start; index < this.routes.length; index++) {
        const route = this.routes[index]!;
        if ((!route.method || route.method === method) && route.matches(path)) {
          return route.handle(context, () => dispatch(index + 1));
        }
      }
      return new Response("404 Not Found", { status: 404 });
    };
    let response: Response;
    try {
      response = await dispatch(0);
    } catch (error) {
      console.error(error);
      response = new Response("Internal Server Error", { status: 500 });
    }
    if (request.method !== "HEAD") return response;
    // 不读取响应流，也不等待源流的取消，确保 HEAD 可以立即返回响应头。
    void response.body?.cancel().catch(() => {});
    return new Response(null, response);
  }
}
