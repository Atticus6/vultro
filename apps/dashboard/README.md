Welcome to your new TanStack Start app!

# Getting Started

To run this application:

```bash
bun install
bun --bun run dev
```

# Building For Production

To build this application for production:

```bash
bun --bun run build
```

## Docker

构建好的产物是 `dist/client`（静态资源）与 `dist/server`（Worker + `workerd.capnp`），
镜像里由 workerd 在同一端口提供，不需要额外的 Web 服务器或 Node 进程。

```bash
# 单容器
docker build -t vultro-dashboard .
docker run --rm -p 8787:8787 vultro-dashboard

# 或 compose
docker compose up --build
```

打开 <http://localhost:8787/>：`/` 与静态资源由 assets 服务返回（SPA 回退），
`/api`、`/_vultro`、`/_storage`、`/health` 交给 Worker。

镜像内的启动命令：

```bash
workerd serve dist/server/workerd.capnp --experimental --socket-addr http=*:8787
```

`--experimental` 是 workerd 的 assets 服务要求的；`--socket-addr` 把 capnp 里默认的
`127.0.0.1:8787` 覆盖成容器内监听。

运行镜像不需要 Node：构建阶段从 `workerd` npm 包里取出当前架构的原生二进制并
`strip`，运行阶段是 `gcr.io/distroless/cc-debian12:nonroot`（只有 glibc、
libstdc++、ca-certificates，没有 shell / curl）。

KV 数据（Durable Object 的 SQLite 与 blobs）落在容器里的 `/app/data`，属主是
镜像里的非 root 用户 65532；compose 已经把命名卷 `vultro-data` 挂到该目录，
`docker run` 时请自行 `-v vultro-data:/app/data`，否则容器重建后计数器会归零。

## KV 计数器

`backend/index.ts` 里用 `env.COUNTER` 做了一个计数接口，capnp 里由 workerd 自带的
`/workerd/kv.js` 提供（SQLite 支撑的 `KVNamespace` Durable Object，数据在
`data/kv`，大 value 的 blobs 在 `data/blobs`）：

```bash
curl http://localhost:8787/api/counter   # {"count":1}
curl http://localhost:8787/api/counter   # {"count":2}
```

dev（`bun run dev`）与 preview（`bun run preview`）共用同一个 `data/` 目录，
重启后计数继续累加。绑定名与 namespace id 可在插件里配置：

```ts
workerdBackend({
  kvNamespaces: { COUNTER: "counter" }, // binding → namespace id
  kvDataDir: "data", // 数据目录，相对项目根
});
```

## Styling

This project uses [Tailwind CSS](https://tailwindcss.com/) for styling.

### Removing Tailwind CSS

If you prefer not to use Tailwind CSS:

1. Remove the demo pages in `src/routes/demo/`
2. Replace the Tailwind import in `src/styles.css` with your own styles
3. Remove `tailwindcss()` from the plugins array in `vite.config.ts`
4. Remove `@tailwindcss/vite` and `tailwindcss` from `package.json`

## Routing

This project uses [TanStack Router](https://tanstack.com/router) with file-based routing. Routes are managed as files in `src/routes`.

### Adding A Route

To add a new route to your application just add a new file in the `./src/routes` directory.

TanStack will automatically generate the content of the route file for you.

Now that you have two routes you can use a `Link` component to navigate between them.

### Adding Links

To use SPA (Single Page Application) navigation you will need to import the `Link` component from `@tanstack/react-router`.

```tsx
import { Link } from "@tanstack/react-router";
```

Then anywhere in your JSX you can use it like so:

```tsx
<Link to="/about">About</Link>
```

This will create a link that will navigate to the `/about` route.

More information on the `Link` component can be found in the [Link documentation](https://tanstack.com/router/v1/docs/framework/react/api/router/linkComponent).

### Using A Layout

In the File Based Routing setup the layout is located in `src/routes/__root.tsx`. Anything you add to the root route will appear in all the routes. The route content will appear in the JSX where you render `{children}` in the `shellComponent`.

Here is an example layout that includes a header:

```tsx
import { createRootRoute, HeadContent, Scripts } from "@tanstack/react-router";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "My App" },
    ],
  }),
  shellComponent: ({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <header>
          <nav>
            <Link to="/">Home</Link>
            <Link to="/about">About</Link>
          </nav>
        </header>
        {children}
        <Scripts />
      </body>
    </html>
  ),
});
```

More information on layouts can be found in the [Layouts documentation](https://tanstack.com/router/latest/docs/framework/react/guide/routing-concepts#layouts).

## Server Functions

TanStack Start provides server functions that allow you to write server-side code that seamlessly integrates with your client components.

```tsx
import { createServerFn } from "@tanstack/react-start";

const getServerTime = createServerFn({
  method: "GET",
}).handler(async () => {
  return new Date().toISOString();
});

// Use in a component
function MyComponent() {
  const [time, setTime] = useState("");

  useEffect(() => {
    getServerTime().then(setTime);
  }, []);

  return <div>Server time: {time}</div>;
}
```

## API Routes

You can create API routes by using the `server` property in your route definitions:

```tsx
import { createFileRoute } from "@tanstack/react-router";
import { json } from "@tanstack/react-start";

export const Route = createFileRoute("/api/hello")({
  server: {
    handlers: {
      GET: () => json({ message: "Hello, World!" }),
    },
  },
});
```

## Data Fetching

There are multiple ways to fetch data in your application. You can use TanStack Query to fetch data from a server. But you can also use the `loader` functionality built into TanStack Router to load the data for a route before it's rendered.

For example:

```tsx
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/people")({
  loader: async () => {
    const response = await fetch("https://swapi.dev/api/people");
    return response.json();
  },
  component: PeopleComponent,
});

function PeopleComponent() {
  const data = Route.useLoaderData();
  return (
    <ul>
      {data.results.map((person) => (
        <li key={person.name}>{person.name}</li>
      ))}
    </ul>
  );
}
```

Loaders simplify your data fetching logic dramatically. Check out more information in the [Loader documentation](https://tanstack.com/router/latest/docs/framework/react/guide/data-loading#loader-parameters).

# Learn More

You can learn more about all of the offerings from TanStack in the [TanStack documentation](https://tanstack.com).

For TanStack Start specific documentation, visit [TanStack Start](https://tanstack.com/start).
