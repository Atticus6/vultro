---
title: 身份与鉴权
description: JWT / JWKS 验签、ctx.auth、系统接口的 admin token，以及本地开发放行规则。
---

Vultro 区分两类身份：

1. **普通用户**：Convex 客户端携带的 JWT，供业务函数使用；
2. **管理员**：官方 dashboard / 系统接口使用的 admin token。

## 用户 JWT

配置 JWKS 后，HTTP 与 WebSocket 都会校验 `Authorization: Bearer <jwt>`：

```bash
VULTRO_AUTH_JWKS_URI=https://your-issuer/.well-known/jwks.json
VULTRO_AUTH_ISSUER=https://your-issuer
VULTRO_AUTH_AUDIENCE=your-audience
```

也可以只配置 `VULTRO_AUTH_DOMAIN`，运行时自动拼
`/.well-known/jwks.json`。JWKS 会缓存，第一次校验时才发起网络请求。

业务函数：

```ts
export const me = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Not signed in");
    return identity;
  },
});
```

返回的 `UserIdentity` 包含 `subject`、`issuer`、`tokenIdentifier`、`email`
等字段。`tokenIdentifier` 形如 `<issuer>|<subject>`，适合作为稳定的用户键。

> 不要把业务鉴权建立在未验签的 JWT 上。只有 `ctx.auth.getUserIdentity()`
> 返回的身份才是可信的。

## 测试身份

`@vultro/test` 的 `t.withIdentity()` 可以注入身份：

```ts
const asAda = t.withIdentity({ subject: "ada", email: "ada@example.com" });
const identity = await asAda.query(api.users.me);
```

默认 issuer 是 `https://vultro-test.example`。

## 系统接口

系统 UDF 与 `/api/shapes2`、`/api/usage`、`/api/app_metrics/*` 等默认只允许
localhost。非 localhost 请求必须配置：

```bash
VULTRO_ADMIN_TOKEN=<strong-random-token>
```

并携带：

```http
Authorization: Convex <token>
```

官方 dashboard 可能发送 `Authorization: Bearer <admin key>`，兼容层也接受这种
形式。admin token 只用于系统接口，不会传给业务函数。

## 本地开发

- Cloudflare 的 Vite 插件会向 dev 配置注入信任 localhost 的变量；
- Bun / Node 的 dev server 通过 Unix socket 连接，来源被视为本机；
- 因此本地打开官方 dashboard 不需要设置 `VULTRO_ADMIN_TOKEN`。

生产环境不要默认开放系统接口，也不要把 token 写进日志或长期存储。
