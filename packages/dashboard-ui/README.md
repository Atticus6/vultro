# @vultro/dashboard-ui

[简体中文](README.zh-CN.md)

Shared React components for the self-hosted Dashboard. Built on [`@vultro/ui`](../ui/README.md), this package provides deployment layouts and data-management UI. The host app manages sign-in, routing, and reads and writes against the deployment.

## Usage

Declare `"@vultro/dashboard-ui": "workspace:*"` and `"@vultro/ui": "workspace:*"` in the app's `package.json`. Import the theme and dashboard styles, and include this package in the Tailwind source scan. The path below is relative to `apps/dashboard-self-hosted/src/styles.css`:

```css
@import "@vultro/ui/globals.css";
@import "@vultro/dashboard-ui/deployment-dashboard.css";

@source "../../../packages/dashboard-ui/src/**/*.{ts,tsx}";
```

Import components from `@vultro/dashboard-ui`, for example `import { PageHeader, PageBody } from "@vultro/dashboard-ui"`. Components that render internal route links need a TanStack Router context from the host.

| Export                                   | Purpose                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| `PageHeader`, `PageBody`, `SettingsCard` | Dashboard page layouts and settings sections                                                |
| `DocumentEditor`                         | Edit table documents in a field-based form or as JSON                                       |
| `FunctionRunnerPanel`                    | Edit arguments and display results and execution state; the host supplies the function call |
| `SchemaGraph`                            | Visualize relationships between tables, fields, and indexes                                 |
| `useRememberedTable`                     | Remember the most recently selected table                                                   |

This package is private to the workspace. Run `bun run --filter @vultro/dashboard-ui typecheck` from the repository root, and use the [self-hosted Dashboard](../../apps/dashboard-self-hosted/README.md) to see the components in context.
