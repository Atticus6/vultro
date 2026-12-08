# @vultro/ui

Shared shadcn + Tailwind v4 component package used by `plays/play-*` and `apps/dashboard-self-hosted`.

- Component source: `src/components`
- Hooks: `src/hooks` (for example `use-mobile`, used by Sidebar)
- Utilities: `src/lib`
- Tailwind / shadcn theme: `src/styles/globals.css`

`sidebar` / `chart` / `sheet` / `tooltip` come straight from shadcn's `base-nova`
registry; `chart` depends on `recharts@3.8.0`, installed with this package.

- Everything is exported through `@vultro/ui/*` subpaths, for example:

```tsx
import { Button } from "@vultro/ui/components/button"
import { Card, CardContent } from "@vultro/ui/components/card"
import {
  Sidebar,
  SidebarProvider,
  SidebarInset,
} from "@vultro/ui/components/sidebar"
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@vultro/ui/components/chart"
import { cn } from "@vultro/ui/lib/utils"
```

## Adding components

Run from the repository root:

```bash
bunx --bun shadcn@latest add card input checkbox badge separator -c packages/ui
```

`packages/ui/components.json` already defines the `@vultro/ui` alias, so
components are written to `packages/ui/src/components`.

## Usage

`plays/play-*` pull this package in as a workspace dependency:

```json
{
  "dependencies": {
    "@vultro/ui": "workspace:*"
  }
}
```

and load the theme CSS first in `src/client.tsx`:

```ts
import "@vultro/ui/globals.css"
import "./styles.css"
```
