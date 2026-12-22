# @vultro/ui

[简体中文](README.zh-CN.md)

Shared React components and the Tailwind CSS v4 theme for Vultro. This is a private workspace package. Declare `"@vultro/ui": "workspace:*"` in the consuming app's `package.json`.

## Usage

Import the base styles and theme from your app's global CSS entry. The app's Tailwind CSS v4 build processes the import:

```css
@import "@vultro/ui/globals.css";
```

Import components by subpath:

```tsx
import { Button } from "@vultro/ui/components/button";

export function SaveButton() {
  return <Button type="submit">Save</Button>;
}
```

| Export                    | Purpose                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `@vultro/ui/globals.css`  | Tailwind, base styles, and theme variables; apps can add `@source` for their own files |
| `@vultro/ui/theme.css`    | Light, dark, and semantic color variables on their own                                 |
| `@vultro/ui/components/*` | Buttons, form controls, dialogs, sidebars, tables, charts, and messaging components    |
| `@vultro/ui/hooks/*`      | Shared hooks, including `use-mobile` and `use-departing-rows`                          |
| `@vultro/ui/lib/utils`    | The `cn` class name utility                                                            |

Deployment layouts and domain-specific components such as the document editor live in [`@vultro/dashboard-ui`](../dashboard-ui/README.md). See the [self-hosted Dashboard](../../apps/dashboard-self-hosted/README.md) for a consuming app.

Run `bun run --filter @vultro/ui typecheck` from the repository root to check types.
