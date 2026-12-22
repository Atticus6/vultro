# Vultro Self-hosted Dashboard

[简体中文](README.zh-CN.md)

The Vultro self-hosted dashboard: connect to any Vultro / Convex-compatible deployment to
browse data, run functions and inspect logs and schema.

Based on Convex's official
[`dashboard-self-hosted`](https://github.com/get-convex/convex-backend/tree/main/npm-packages/dashboard-self-hosted),
but implemented with:

- **TanStack Router file routes**: `src/routes/**` generates `routeTree.gen.ts` automatically;
- **`@vultro/ui`**: shared shadcn components and the Tailwind v4 theme;
- **official shadcn Sidebar / Chart**: the sidebar supports icon collapse, a mobile Sheet and
  ⌘/Ctrl+B; Health charts use `ChartContainer` + Recharts;
- **pure SPA**: no Next.js and no backend of its own; it connects over HTTP + WebSocket to the
  deployment entered on the login page.

## Quick start

From the repository root, start the Demo backend in one terminal:

```bash
(cd plays/demo && bun run dev)
```

In another terminal at the repository root, start the Dashboard:

```bash
cd apps/dashboard-self-hosted
bun run dev
```

Open <http://localhost:6790> and enter `http://localhost:4000/convex` as the **Deployment URL**. Leave **Admin Key** blank for a local dev backend without `CONVEX_ADMIN_TOKEN`; if configured, enter the matching key. The development backend also prints a link to the hosted Dashboard that includes the deployment URL. See the [Nitro integration](../../packages/nitro/README.md) for mount and admin settings.

You can prefill the URL locally with `http://localhost:6790/?deploymentUrl=http://localhost:4000/convex`. The optional `adminKey` query parameter is removed after being read; use the sign-in form for actual deployment keys.

## Deployment (Cloudflare Workers)

Live at: <https://dashboard-embedded.vultro.app>

- Config: [`nitro.config.ts`](./nitro.config.ts), preset `cloudflare-module`, Worker name
  `vultro-dashboard-self-hosted`; Vite builds the SPA and Nitro writes static assets +
  Worker entry to `.output/`;
- Select the target account with `CLOUDFLARE_ACCOUNT_ID`, for example `CLOUDFLARE_ACCOUNT_ID=<account-id> bun run deploy`;
- Deploy command: `bun run deploy` (`vite build` → `.output/` + `wrangler deploy`); run
  `bun run deploy:dry` first to verify the output;
- Domain and fast-IP preference:
  - **rule layer**: Worker route `dashboard-embedded.vultro.app/*` (zone `vultro.app`),
    declared by `cloudflare.wrangler.routes` in `nitro.config.ts` and applied on deploy;
  - **resolution layer**: a **grey-cloud** CNAME `dashboard-embedded` → `cdn.vultro.app`
    in DNS, so visitors in mainland China go through the preferred edge IPs behind
    cdn.vultro.app;
  - do not turn the domain into a Cloudflare "custom domain" (orange cloud), or resolution is
    taken over by Cloudflare again and the preference stops working;
- Rollback: find the previous version with
  `cf workers deployments list --worker vultro-dashboard-self-hosted`; to take it fully offline, delete
  the Worker route first, then the DNS record.

## Pages

| Route                                      | Contents                                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `/`                                        | Deployment health, table / function / document / file counts, recent call statistics                   |
| `/data`                                    | Table selection, paginated browsing, field filters, JSON editing, bulk delete, clear and create tables |
| `/functions`                               | Browse functions by component or module, inspect argument validators, and run functions                |
| `/schedules/functions`, `/schedules/crons` | Inspect scheduled jobs and cron definitions                                                            |
| `/files`                                   | `ctx.storage` file metadata and downloads                                                              |
| `/logs`                                    | Polls `/api/app_metrics/stream_function_logs`, with search / pause / detail expansion                  |
| `/history`                                 | Document write history and date filtering                                                              |
| `/schema`                                  | Tables, fields, indexes and `/api/json_schemas`                                                        |
| `/settings`                                | General / Environment Variables / Components / Authentication / Integrations / Usage Limits            |

The "New limit" action on the settings page writes directly to the deployment's
`_vultro_usage_limits` table; Custom Domains / Project Settings / Project Usage read
Vultro's `_system/frontend/*` and the platform settings endpoints. Convex-Cloud-only
features (real deployment pausing, OAuth providers, cloud backups / integrations) have no
backend in self-hosted, and the pages state those boundaries explicitly.

File upload and scheduling depend on system UDFs added to the core:

- `_system/frontend/fileStorageV2:generateUploadUrl` / `deleteFiles`;
- `_system/frontend/scheduler:schedule` / `cancel` / `cancelAll`.

## Environment variables

Optional Vite build-time variables:

| Variable                          | Purpose                                                                            |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| `VITE_DEPLOYMENT_URL`             | Default deployment address                                                         |
| `VITE_ADMIN_KEY`                  | Default admin key; embedded in the client build, so use only for local development |
| `VITE_DEPLOYMENT_NAME`            | Name shown in the sidebar                                                          |
| `VITE_USE_CURRENT_DEPLOYMENT_API` | When `"true"`, try `/api/current_deployment` for auto-login                        |

Iframe embedding is also supported: the dashboard sends
`{ type: "dashboard-credentials-request" }` to the parent window, which replies with
`{ type: "dashboard-credentials", deploymentUrl, adminKey, deploymentName? }`.

## Build

```bash
bun run build        # .output/（public 静态资源 + server Worker 入口）
bun run preview
```

The output is built with Nitro's `cloudflare-module` preset: `.output/public` holds the
hashed Vite assets and `.output/server/wrangler.json` describes the Worker entry and routes.
Unknown paths still fall back to `index.html` so browser history routing keeps working.

## DevTools script

The build also emits a standalone ESM bundle at `.output/public/devtools.js`, deployed as
`https://dashboard-embedded.vultro.app/devtools.js`. Other sites can load the DevTools
overlay directly; all of its source and translations are bundled into that single file:

```html
<script
  type="module"
  src="https://dashboard-embedded.vultro.app/devtools.js?position=bottom-right"
></script>
```

`position` supports `bottom-right`, `bottom-left`, `top-right` and `top-left`; the
optional `locale=en|zh` query parameter sets the initial language. The response sends
`Access-Control-Allow-Origin: *` so cross-origin sites can load it.

## Internationalization

The dashboard ships with Chinese and English UIs. The language is switched at the bottom of
the sidebar or in the top-right corner of the login page; the choice is stored in
`localStorage` (`vultro.dashboard.locale`), and the browser language is used when nothing
has been chosen.

- Messages live in [`src/lib/i18n/en.json`](./src/lib/i18n/en.json) and
  [`src/lib/i18n/zh.json`](./src/lib/i18n/zh.json);
- `TranslationKey` is derived from the keys in `en.json`, so a typo in `t("…")` fails type
  checking;
- `zh.json` is constrained to `Record<TranslationKey, string>`, so a missing translation also
  fails to compile;
- Placeholders use `{name}` and are interpolated via `t("key", { name })`.

When adding copy, add the English key first, then the Chinese translation, then use
`useI18n().t` in the component.

## Agent bridge

The dashboard is agent-ready through ui-sdk: `src/lib/agent.ts` creates one bridge before
React renders and exposes it in two ways:

- `window.vultroAgent` in the browser console / DevTools (`snapshot()`, `query()`, `act()`);
- WebMCP `registerTools` where the browser supports `document.modelContext` (a no-op
  elsewhere), so the browser's own agent sees the same three tools.

Steps on elements marked `data-agent-confirm` never run on their own: the bridge parks
them in `src/lib/agent-approval.ts`, `components/agent-approval.tsx` shows the dashboard's
own `ConfirmDialog`, and only a person can approve or reject. Destructive controls
(delete documents / files, clear a table, cancel schedules, disconnect integrations,
delete an environment variable, run a mutation or action) carry that marker.

`data-agent-secret` keeps a value fillable but unreadable (the environment-variable value
column); `aria-label` gives icon buttons and repeated row actions unique names.

## Tests

```bash
bun run test         # URL / schema parsing / formatting
bun run typecheck
```

UI smoke testing is recommended in a real browser: login, Data add / edit, Functions run,
Logs polling, Settings limit create / delete.
