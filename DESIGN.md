---
version: alpha
name: OpenCode-console-design
description: |
  The product design system of OpenCode: a dense desktop console, not a marketing page. UI text is set in Inter at 13px on a neutral grey ramp over a #fafafa canvas, while monospace is reserved for code artefacts — ids, command lines, JSON, log lines, runtime values. Surfaces are one white layer separated by 1px hairlines instead of shadows, controls keep a real radius ladder (4px checkbox, 6px controls, 8–10px list cards, 12px app frame), and exactly one interactive blue (#034cff) carries focus, links and selection. Status is a 6px dot plus one muted word, never a coloured pill or an ASCII marker. Layout follows the Convex dashboard skeleton — an app top bar with team/project switcher, deployment pill and global search, a 156px icon-and-label nav rail, and list–detail pages that split into a 20–22rem list panel and a flexible detail pane — while every colour, radius and type decision stays in this console language.

colors:
  canvas: "#fafafa"
  surface: "#ffffff"
  surface-soft: "#f2f2f2"
  ink: "#161616"
  ink-deep: "#080808"
  charcoal: "#242424"
  body: "#3a3a3a"
  mute: "#5c5c5c"
  stone: "#808080"
  ash: "#aeaeae"
  hairline: "rgba(0,0,0,0.10)"
  hairline-strong: "rgba(0,0,0,0.16)"
  accent: "#034cff"
  accent-hover: "#0036c4"
  accent-active: "#002b9b"
  warning: "#f5a623"
  success: "#2dba26"
  danger: "#ed4831"
  on-ink: "#ffffff"
  canvas-dark: "#161616"
  surface-dark: "#242424"
  surface-soft-dark: "#2e2e2e"
  ink-dark: "#fafafa"
  body-dark: "#dbdbdb"
  mute-dark: "#aeaeae"
  ash-dark: "#5c5c5c"
  hairline-dark: "rgba(255,255,255,0.12)"
  hairline-strong-dark: "rgba(255,255,255,0.18)"
  accent-dark: "#4d8dff"

typography:
  metric-lg:
    fontFamily: Inter
    fontSize: 24px
    fontWeight: 670
    lineHeight: 1.2
    letterSpacing: -0.02em
  page-title:
    fontFamily: Inter
    fontSize: 16px
    fontWeight: 670
    lineHeight: 1.35
    letterSpacing: -0.01em
  section-title:
    fontFamily: Inter
    fontSize: 16px
    fontWeight: 530
    lineHeight: 1.35
    letterSpacing: -0.01em
  control-md:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: 530
    lineHeight: 1.4
    letterSpacing: -0.003em
  body-md:
    fontFamily: Inter
    fontSize: 13px
    fontWeight: 440
    lineHeight: 1.5
    letterSpacing: -0.003em
  body-strong:
    fontFamily: Inter
    fontSize: 13px
    fontWeight: 530
    lineHeight: 1.5
    letterSpacing: -0.003em
  label-md:
    fontFamily: Inter
    fontSize: 12px
    fontWeight: 530
    lineHeight: 1.4
    letterSpacing: 0
  caption-md:
    fontFamily: Inter
    fontSize: 12px
    fontWeight: 440
    lineHeight: 1.5
    letterSpacing: 0
  micro-md:
    fontFamily: Inter
    fontSize: 11px
    fontWeight: 440
    lineHeight: 1.45
    letterSpacing: 0
  code-md:
    fontFamily: OpenMono
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.6
    letterSpacing: 0

rounded:
  none: 0px
  xs: 4px
  sm: 6px
  md: 8px
  lg: 10px
  xl: 12px
  full: 9999px

spacing:
  xxs: 2px
  xs: 4px
  tight: 6px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  xxl: 32px
  rail: 156px

components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.on-ink}"
    typography: "{typography.control-md}"
    rounded: "{rounded.sm}"
    padding: 0px 10px
    height: 32px
  button-primary-active:
    backgroundColor: "{colors.ink-deep}"
    textColor: "{colors.on-ink}"
    rounded: "{rounded.sm}"
  button-outline:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline-strong}"
    typography: "{typography.control-md}"
    rounded: "{rounded.sm}"
    padding: 0px 10px
    height: 32px
  button-secondary:
    backgroundColor: "{colors.surface-soft}"
    textColor: "{colors.ink}"
    typography: "{typography.control-md}"
    rounded: "{rounded.sm}"
    padding: 0px 10px
    height: 32px
  button-disabled:
    backgroundColor: "{colors.surface-soft}"
    textColor: "{colors.ash}"
    rounded: "{rounded.sm}"
    height: 32px
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.mute}"
    typography: "{typography.control-md}"
    rounded: "{rounded.sm}"
    padding: 0px 8px
    height: 32px
  button-destructive:
    backgroundColor: "color-mix(in oklab, #ed4831 10%, transparent)"
    textColor: "{colors.danger}"
    typography: "{typography.control-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-disabled:
    backgroundColor: "{colors.surface-soft}"
    textColor: "{colors.ash}"
    rounded: "{rounded.sm}"
    height: 32px
  text-input:
    backgroundColor: "{colors.surface-soft}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline-strong}"
    typography: "{typography.body-md}"
    rounded: "{rounded.sm}"
    padding: 0px 12px
    height: 40px
  text-input-dense:
    backgroundColor: "{colors.surface-soft}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline-strong}"
    typography: "{typography.body-md}"
    rounded: "{rounded.sm}"
    padding: 0px 10px
    height: 32px
  text-input-focused:
    backgroundColor: "{colors.surface}"
    borderColor: "{colors.accent}"
    rounded: "{rounded.sm}"
  checkbox:
    backgroundColor: "{colors.surface}"
    borderColor: "{colors.hairline-strong}"
    rounded: "{rounded.xs}"
    height: 16px
  checkbox-checked:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.on-ink}"
    borderColor: "{colors.ink}"
    rounded: "{rounded.xs}"
  status-dot:
    backgroundColor: "{colors.success}"
    rounded: "{rounded.full}"
    height: 6px
  status-pill:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline-strong}"
    typography: "{typography.caption-md}"
    rounded: "{rounded.full}"
    padding: 0px 8px
    height: 24px
  badge-count:
    backgroundColor: "{colors.surface-soft}"
    textColor: "{colors.mute}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    padding: 0px 8px
    height: 20px
  topbar:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline}"
    typography: "{typography.body-md}"
    rounded: "{rounded.none}"
    padding: 0px 12px
    height: 48px
  command-search:
    backgroundColor: "{colors.surface-soft}"
    textColor: "{colors.mute}"
    borderColor: "{colors.hairline}"
    typography: "{typography.caption-md}"
    rounded: "{rounded.sm}"
    padding: 0px 8px
    height: 32px
  nav-item:
    backgroundColor: "transparent"
    textColor: "{colors.mute}"
    typography: "{typography.body-md}"
    rounded: "{rounded.sm}"
    padding: 0px 8px
    height: 32px
  nav-item-active:
    backgroundColor: "{colors.surface-soft}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    height: 32px
  list-panel:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline}"
    rounded: "{rounded.none}"
    padding: 12px
  table-header:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.mute}"
    borderColor: "{colors.hairline}"
    typography: "{typography.label-md}"
    rounded: "{rounded.none}"
    padding: 0px 12px
    height: 36px
  table-row:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline}"
    typography: "{typography.control-md}"
    rounded: "{rounded.none}"
    padding: 8px 12px
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline}"
    typography: "{typography.body-md}"
    rounded: "{rounded.lg}"
    padding: 16px
  page-header:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline}"
    typography: "{typography.page-title}"
    rounded: "{rounded.none}"
    padding: 16px 24px
  empty-state:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline}"
    typography: "{typography.section-title}"
    rounded: "{rounded.lg}"
    padding: 24px
  code-block:
    backgroundColor: "{colors.surface-soft}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline}"
    typography: "{typography.code-md}"
    rounded: "{rounded.sm}"
    padding: 12px
  dialog:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    borderColor: "{colors.hairline}"
    typography: "{typography.body-md}"
    rounded: "{rounded.xl}"
    padding: 16px
  kbd:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.mute}"
    borderColor: "{colors.hairline-strong}"
    typography: "{typography.micro-md}"
    rounded: "{rounded.xs}"
    padding: 0px 4px
    height: 18px
---

## Overview

OpenCode's product surfaces — the plays, `apps/dashboard-self-hosted`, `apps/custom` and the
platform console — are a **dense desktop application**. The design system below is the
contract for those surfaces and is implemented by
[`packages/ui/src/styles/globals.css`](./packages/ui/src/styles/globals.css); Tailwind
utilities and the CSS variables there are the only legal way to reach these values.

The layout skeleton follows the Convex dashboard, because operators already know it: a
top bar carrying team / project / deployment context plus a global "find anything" search,
a narrow icon-and-label nav rail, then list–detail pages with a fixed list panel and a
flexible detail pane. Everything visual — type, colour, radius, density — comes from this
console language, not from Convex's own dark theme.

**Key Characteristics:**

- **Inter for UI, monospace only for code artefacts.** Body text is 13px / 1.5 with
  `-0.003em` tracking; mono is a semantic signal, never the body font.
- **Neutral grey ramp on `#fafafa`.** Warm cream and warm ink are gone; the ramp runs
  `#ffffff` → `#f2f2f2` → `#fafafa` → `#161616` → `#080808`.
- **Hairlines instead of shadows.** One 1px `{colors.hairline}` rule separates every
  layer; there is no drop shadow anywhere in the system.
- **One interactive blue.** `{colors.accent}` (`#034cff`) is reserved for focus rings,
  links and selection; primary buttons are ink-filled, not blue.
- **Status is a dot plus a word.** A 6px filled dot and one muted word (`Live`,
  `Connecting`, `Paused`) — never a coloured pill, never `[ok]` / `[x]` text markers.
- **A real radius ladder.** 4px checkbox, 6px controls, 8–10px list cards, 12px app frame
  and dialog. The system does _not_ collapse to one square corner.
- **Density is the point.** 4px spacing unit, 28–32px controls, 32–36px table rows,
  16px page padding. This is an operator console, not a reading page.

## Colors

> **Source of truth:** `packages/ui/src/styles/globals.css`. Every value below exists
> there as a CSS variable; components must consume the variable, never the literal.

### Neutrals

One neutral ramp carries the entire light theme. Nothing in it is tinted warm or cool.

| Token                   | Value     | Use                                                              |
| ----------------------- | --------- | ---------------------------------------------------------------- |
| `{colors.canvas}`       | `#fafafa` | App background, nav rail, page canvas, table header fill         |
| `{colors.surface}`      | `#ffffff` | Cards, list rows, dialogs, the single raised layer per screen    |
| `{colors.surface-soft}` | `#f2f2f2` | Recessed layer: active nav item, input fill, command chip, badge |
| `{colors.ink}`          | `#161616` | Primary text, primary button fill, selected checkbox             |
| `{colors.ink-deep}`     | `#080808` | Pressed primary button                                           |
| `{colors.charcoal}`     | `#242424` | Dark-mode raised surface; near-ink text where ink is too heavy   |
| `{colors.body}`         | `#3a3a3a` | Dense body copy and table cells                                  |
| `{colors.mute}`         | `#5c5c5c` | Secondary text, metadata, inactive nav, table headers            |
| `{colors.stone}`        | `#808080` | Tertiary hints, icon strokes at rest                             |
| `{colors.ash}`          | `#aeaeae` | Placeholder glyphs, disabled text, in-type separators            |

### Lines

| Token                      | Value              | Use                                                             |
| -------------------------- | ------------------ | --------------------------------------------------------------- |
| `{colors.hairline}`        | `rgba(0,0,0,0.10)` | Row dividers, section rules, panel borders, top bar bottom edge |
| `{colors.hairline-strong}` | `rgba(0,0,0,0.16)` | Input and checkbox outlines, `kbd` borders, stronger separators |

Hairlines are 1px and never doubled: a bordered panel and a bordered row inside it must
share one rule, not stack two.

### Status and interaction

| Token                    | Value     | Use                                                                         |
| ------------------------ | --------- | --------------------------------------------------------------------------- |
| `{colors.accent}`        | `#034cff` | Focus ring, inline links, text selection, active tab underline              |
| `{colors.accent-hover}`  | `#0036c4` | Pressed link                                                                |
| `{colors.accent-active}` | `#002b9b` | Deeply pressed link                                                         |
| `{colors.success}`       | `#2dba26` | `Live` dot, successful deploy, healthy function                             |
| `{colors.warning}`       | `#f5a623` | `Connecting`, degraded, paused                                              |
| `{colors.danger}`        | `#ed4831` | Error text and the destructive icon; destructive buttons use it at 10% fill |

Status colours are **dot and icon only**. Their contrast on `{colors.canvas}` is below
4.5:1 by design, so a status word is always set in `{colors.mute}` next to the dot rather
than in the status colour.

### Dark mode

Dark mode is a first-class theme (`.dark` on `<html>`), not a special hero surface. It
inverts the same ramp instead of inventing a new one.

| Token                           | Light     | Dark      | Use                               |
| ------------------------------- | --------- | --------- | --------------------------------- |
| `{colors.canvas-dark}`          | `#fafafa` | `#161616` | App background                    |
| `{colors.surface-dark}`         | `#ffffff` | `#242424` | Cards, dialogs, rows              |
| `{colors.surface-soft-dark}`    | `#f2f2f2` | `#2e2e2e` | Recessed layer, input fill        |
| `{colors.ink-dark}`             | `#161616` | `#fafafa` | Primary text                      |
| `{colors.body-dark}`            | `#3a3a3a` | `#dbdbdb` | Dense body copy                   |
| `{colors.mute-dark}`            | `#5c5c5c` | `#aeaeae` | Secondary text                    |
| `{colors.ash-dark}`             | `#aeaeae` | `#5c5c5c` | Disabled text, in-type separators |
| `{colors.hairline-dark}`        | 10% black | 12% white | Dividers                          |
| `{colors.hairline-strong-dark}` | 16% black | 18% white | Input outlines                    |
| `{colors.accent-dark}`          | `#034cff` | `#4d8dff` | Focus ring, links                 |

The only token that is _re-tuned_ rather than inverted is the accent: `#034cff` on
`#161616` is unreadable, so dark mode lifts it to `#4d8dff`.

### Contrast

Approximate ratios against `{colors.canvas}` (`#fafafa`). Use this table when choosing a
text colour, not a colour picker.

| Foreground         | Ratio   | Allowed for                                                       |
| ------------------ | ------- | ----------------------------------------------------------------- |
| `{colors.ink}`     | ~16.9:1 | Any text, any size                                                |
| `{colors.body}`    | ~11.3:1 | Any text                                                          |
| `{colors.mute}`    | ~6.4:1  | Body text down to 11px, table headers                             |
| `{colors.stone}`   | ~3.9:1  | Non-text only: icon strokes, borders, 16px+ labels                |
| `{colors.ash}`     | ~2.2:1  | Decorative only: placeholder glyphs, disabled, in-type separators |
| `{colors.accent}`  | ~5.8:1  | Links and focus, any size                                         |
| `{colors.success}` | ~2.5:1  | Dot / icon only                                                   |
| `{colors.warning}` | ~2.0:1  | Dot / icon only                                                   |
| `{colors.danger}`  | ~3.7:1  | Icon and 16px+ semibold text; body error copy stays in ink        |

## Typography

### Families

| Role                   | Stack                                                                                  | Notes                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| UI text                | `Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`               | No webfont download; Inter when installed, platform UI font otherwise                             |
| Code / ids / terminals | `OpenMono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Sarasa Mono SC", …` | CJK mono faces are appended so Chinese text inside code does not fall back to a proportional face |

Base type is declared once on `body`: **13px / 1.5, `letter-spacing: -0.003em`**, with
grayscale antialiasing. Components inherit it and change only size or weight.

### Scale

| Role                         | Size / weight | Use                                                            |
| ---------------------------- | ------------- | -------------------------------------------------------------- |
| `{typography.metric-lg}`     | 24 / 670      | Stat card and chart-header values (paired with `tabular-nums`) |
| `{typography.page-title}`    | 16 / 670      | The single page title in a `{components.page-header}`          |
| `{typography.section-title}` | 16 / 530      | Card titles, dialog titles, panel headings, empty-state titles |
| `{typography.control-md}`    | 14 / 530      | Buttons, tabs, table cells, form values, settings sub-nav      |
| `{typography.body-md}`       | 13 / 440      | Default body copy, nav-rail labels, list rows, descriptions    |
| `{typography.label-md}`      | 12 / 530      | Table column headers, form labels, status pills                |
| `{typography.caption-md}`    | 12 / 440      | Metadata, timestamps, counts, help text                        |
| `{typography.micro-md}`      | 11 / 440      | Count badges, `{components.kbd}`, the densest table metadata   |
| `{typography.code-md}`       | 12 / 400 mono | Document ids, JSON, log lines, command lines                   |

**13 or 14?** The application base is 13px, but Tailwind's `text-sm` is 14px and most
controls default to it. The rule: **13px for reading and navigation, 14px for controls and
tabular data** (buttons, table cells, form values, the settings sub-nav). Never mix both
sizes inside one component.

No role goes below 11px, and 11px is only for micro-metadata — never for body copy or
anything interactive. There is no display size: the console has no hero.

### Weight

The console app ships Inter's variable weights 440 / 530 / 670. This repository approximates
them with Tailwind's `font-normal` (400), `font-medium` / `font-semibold` (500 / 600) and
`font-bold` (700). Do not add a fourth distinct weight to a screen: a page uses 440 for
copy, 530 for structure, and 670 only for the page title and metric values.

### Monospace discipline

Monospace means "this is literally a code artefact". It is used for:

- document ids, table `_id` values, deployment refs and slugs;
- command lines, env var values, JSON and log output;
- keybinding hints (`kbd`) and short hashes.

It is **not** used for prose, labels, headings, navigation, buttons, table headers or the
connection-status word. If a string is prose a human wrote, it is Inter.

### Numerals

Any number that can change while the user watches — metrics, counts, durations, row
counts, byte sizes — gets `tabular-nums` so digits do not jitter on each update.

## Layout and density

### App shell

The console uses the Convex dashboard skeleton at four levels, all inside one viewport
with no page-level scrolling behind a fixed rail.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ topbar 48px: [mark] team / project v  [deployment pill]  search  @      │
├──────────────┬───────────────────────────┬──────────────────────────────┤
│ nav rail     │ list panel 20-22rem       │ detail / content             │
│ 156px        │ tables / functions        │ grid / editor                │
│ icon + label │ files                     │ settings                     │
│ 32px rows    │ search + rows             │ page header + body           │
│              │                           │                              │
│ collapse     │                           │                              │
└──────────────┴───────────────────────────┴──────────────────────────────┘
```

Only the detail pane scrolls. The rail and the list panel keep their own scroll container
(`thin-scrollbar`), so switching pages never moves the top bar.

### Top bar

- **`{components.topbar}`:** 48px tall, background `{colors.canvas}`, 1px
  `{colors.hairline}` bottom rule, horizontal padding 12px. It is part of the canvas, not a
  raised surface.
- **Left cluster:** a 20–24px square product mark, then the scope breadcrumb
  (`team / project`) in `{typography.body-strong}` with a chevron that opens the switcher,
  then the **deployment pill**.
- **Deployment pill:** 24px tall, `{rounded.full}`, transparent fill, 1px border in the
  status colour at ~40% opacity, a 6px status dot, the environment word in
  `{typography.caption-md}`, and — when it is a deployment rather than a branch — the
  slug in `{typography.code-md}`. The pill carries the whole "where am I" answer, so it
  must never be truncated without a tooltip.
- **Right cluster:** the command search, then the account avatar (24px, `{rounded.full}`).
- **Command search** (`{components.command-search}`): 32px tall, `{rounded.sm}`,
  `{colors.surface-soft}` fill, no border, a 14px search glyph, placeholder in
  `{colors.mute}`, and a `kbd` hint at the right edge (`/` on the dashboard, `⌘K` in the
  platform console). It is the only always-visible input in the chrome.
- The top bar holds **no buttons with verbs**. Destructive and create actions belong to
  the page header, not the chrome.

### Nav rail

- **Width 156px** (`9.75rem`), background `{colors.canvas}`, 1px right rule. The width is
  tuned so three full CJK menu characters fit on one line — do not shrink it below that
  to gain 20px of content.
- **Item** (`{components.nav-item}`): 32px tall, `{rounded.sm}`, 8px horizontal padding,
  16px Lucide stroke icon at `{colors.stone}`, label in `{typography.body-md}` at
  `{colors.mute}`, 8px gap.
- **Active item** (`{components.nav-item-active}`): `{colors.surface-soft}` fill, label and
  icon step up to `{colors.ink}`. No left bar, no accent colour, no bold.
- **Hover:** the same `{colors.surface-soft}` fill at reduced presence; the label reaches
  `{colors.ink}`.
- **Groups:** the operational pages (Health, Data, Schema, Functions, Files, Schedules,
  Logs) are one group; History and Settings sit below a 1px `{colors.hairline}` rule with
  8px vertical margin. Group labels are `{typography.micro-md}` in `{colors.stone}` and
  never uppercase.
- **Footer:** theme, language, sign-out and "collapse" live at the bottom, in that order,
  separated from the nav groups by a hairline.
- **Collapsed state:** 48px rail with 32px square icon buttons, labels become tooltips,
  the collapse control flips its chevron. Collapsed state is remembered in a cookie.

### List panel

- **Width 20rem** for tables and 22rem for functions and files; 1px right rule; 12px
  padding; vertical scroll of its own.
- Header block: an optional scope selector (a bordered 32px dropdown, e.g. the component
  or table picker), a `{typography.label-md}` group heading, and one create action rendered
  as a ghost button with a `+` icon at the left of the heading row.
- A search input (32px, `{rounded.sm}`) sits directly under the heading when the list can
  exceed ~20 items.
- Rows are 32px, `{typography.body-md}`, 6px radius, hover `{colors.surface-soft}`,
  selected `{colors.surface-soft}` with `{colors.ink}` text. Function names are mono,
  their file:line subtitle is `{typography.micro-md}` in `{colors.stone}`.
- Tree rows indent 16px per level and use a 12px chevron, not a bracket glyph.

### Detail pane and page header

- **Page header:** 16px vertical padding (`py-3` when a toolbar follows), 16–24px
  horizontal padding, 1px bottom rule. Title in `{typography.page-title}`, optional
  description in `{typography.caption-md}` `{colors.mute}` on the second line, actions
  right-aligned and 32px tall. On phones the header stacks title above a wrapping toolbar.
- **Page body:** 16–24px padding, 16px gap between blocks. Never centre content — the
  console reads left-aligned with a max readable width (~62rem) for forms.
- **Settings pages:** a 14rem sub-nav column on the left — 32px rows, 6px radius, 14px
  labels, `{colors.surface-soft}` fill on the active row, 1px right rule at `lg`+ — plus the
  content column. On narrow screens the sub-nav wraps into a row of chips above the
  content instead of a horizontally scrolling strip.
- **Three-column data page:** rail | 20rem table list | grid, with a 26rem document
  inspector appearing only at ≥1600px (`3xl`); below that the inspector is a right-hand
  sheet. This breakpoint is deliberate — an inspector under 1600px squeezes the grid past
  readability.

### Spacing scale

The unit is **4px** (`{spacing.xs}`). Allowed steps: `{spacing.xxs}` (2px), `{spacing.xs}`
(4px), `{spacing.tight}` (6px), `{spacing.sm}` (8px), `{spacing.md}` (12px),
`{spacing.lg}` (16px), `{spacing.xl}` (24px), `{spacing.xxl}` (32px). The nav rail width
is its own token, `{spacing.rail}` (156px).

| Context                      | Value                                              |
| ---------------------------- | -------------------------------------------------- |
| Icon → label                 | `{spacing.sm}`                                     |
| Control padding (horizontal) | `{spacing.sm}` – `{spacing.md}`                    |
| Row vertical padding         | `{spacing.sm}` (table), `{spacing.tight}` (nav)    |
| Card padding                 | `{spacing.lg}` (`{spacing.md}` for `size="sm"`)    |
| Gap between cards / blocks   | `{spacing.lg}`                                     |
| Page padding                 | `{spacing.lg}` narrow, `{spacing.xl}` from `sm` up |
| Section separation           | 1px hairline + `{spacing.lg}` – `{spacing.xl}`     |

Do not introduce 20px, 28px or 40px gaps; if a layout needs more air, it needs a hairline
or a new block, not a bigger gap.

### Control heights

| Height | Class  | Use                                                                       |
| ------ | ------ | ------------------------------------------------------------------------- |
| 24px   | `h-6`  | Icon buttons inside table cells, `micro` chips                            |
| 28px   | `h-7`  | Small button (`size="sm"`), compact section actions, pagination           |
| 32px   | `h-8`  | Default button, nav item, settings sub-nav, toolbar input, command search |
| 36px   | `h-9`  | Large button, table header row                                            |
| 40px   | `h-10` | Standalone form input in a dialog or settings card                        |

Buttons and inputs in the same row must share a height. A 40px input next to a 32px button
is a bug.

## Elevation and depth

The system has **no shadows**. Depth is expressed with three devices only:

1. **Hairline borders.** Every surface is a 1px `{colors.hairline}` rectangle.
2. **One surface step.** `{colors.canvas}` behind, `{colors.surface}` in front,
   `{colors.surface-soft}` for anything recessed (input fill, active nav, selected chip).
3. **Overlay scrim.** Dialogs use `bg-black/40` with a 2px backdrop blur; sheets use
   `bg-black/10` with the lighter blur. The dialog itself is `{colors.surface}` with a
   hairline and `{rounded.xl}`; it still casts no shadow.

Focus is the only glow: `focus-visible` sets a 1px accent border plus a 1px accent ring at
50% opacity. A focus ring never appears on mouse click.

Stacking order is fixed: content `0` → sticky table header `10` → page-level overlay
(e.g. connection lost) `40` → dialog / sheet / popover `50` → floating run button `40`.

## Shapes

### Radius ladder

| Token            | Value  | Use                                                                |
| ---------------- | ------ | ------------------------------------------------------------------ |
| `{rounded.none}` | 0px    | Page header, list panel, nav rail, table rows, full-bleed sections |
| `{rounded.xs}`   | 4px    | Checkbox, `kbd` hint, count badge, product mark tile               |
| `{rounded.sm}`   | 6px    | Buttons, inputs, selects, nav items, code blocks, list rows        |
| `{rounded.md}`   | 8px    | Alert blocks, small grouped containers                             |
| `{rounded.lg}`   | 10px   | Cards, empty states, popovers, chart frames                        |
| `{rounded.xl}`   | 12px   | Dialogs, sheets, the app frame                                     |
| `{rounded.full}` | 9999px | Status dots, avatars, the deployment pill                          |

Radius must not exceed 12px except for the pill and circular avatars. A 16px-rounded card
reads as a marketing block and is wrong here.

### Iconography

Lucide, 16px stroke icons at `1.75` stroke width for navigation, table actions and
toolbars; 14px inside 12px metadata; 12px inside `micro` rows and tree chevrons. Icons are
always `currentColor`. There is **no ASCII iconography** — no `[+]`, `[v]`, `[ok]`,
`[..]` — and no emoji in chrome.

## Components

> Hover states are documented because this is a working console: every interactive element
> needs a rest, hover, focus, active and disabled state.

### Buttons

The default button is **ink-filled**: `{colors.ink}` background, `{colors.on-ink}` text,
32px tall, 10px horizontal padding, `{rounded.sm}`, `{typography.control-md}` (14px / 530).

| Variant       | Token                             | Surface                 | Text                     | Border                     | Use                                                 |
| ------------- | --------------------------------- | ----------------------- | ------------------------ | -------------------------- | --------------------------------------------------- |
| `default`     | `{components.button-primary}`     | `{colors.ink}`          | `{colors.on-ink}`        | none                       | The one primary action of a page or dialog          |
| `outline`     | `{components.button-outline}`     | `{colors.surface}`      | `{colors.ink}`           | `{colors.hairline-strong}` | Secondary actions, toolbar toggles                  |
| `ghost`       | `{components.button-ghost}`       | transparent             | `{colors.mute}`          | none                       | Inline row actions, list-panel create, icon buttons |
| `secondary`   | `{components.button-secondary}`   | `{colors.surface-soft}` | `{colors.ink}`           | none                       | Segmented control segments, filter chips            |
| `destructive` | `{components.button-destructive}` | danger at 10%           | `{colors.danger}`        | none                       | Delete / pause confirmations only                   |
| `link`        | —                                 | transparent             | `{colors.ink}` underline | none                       | Inline prose links                                  |

- **Hover:** the ink fill deepens to `{colors.ink-deep}`; outline turns
  `{colors.surface-soft}`; ghost turns `{colors.surface-soft}` and its label reaches
  `{colors.ink}`.
- **Active:** `{components.button-primary-active}` — 1px downward translation
  (`translate-y-px`), no scale, no other colour change.
- **Disabled:** `{components.button-disabled}` — 50% opacity and `pointer-events: none`; never
  swap to a grey fill inside a toolbar.
- **Sizes:** 24 / 28 / 32 / 36px as in the control-height table; icon-only buttons are
  square with the same height.
- A page gets **at most one** primary button. Everything else is outline or ghost.

### Inputs and form controls

**`{components.text-input}`** — recessed by default: `{colors.surface-soft}` fill, 1px
`{colors.hairline-strong}` border, 40px tall standalone (32px as `{components.text-input-dense}`
inside a toolbar), 12px horizontal padding, `{rounded.sm}`, 14px text.

- **Focus:** `{components.text-input-focused}` — fill flips to `{colors.surface}` and the
  border becomes `{colors.accent}` with a 1px accent ring. There is no outer glow.
- **Invalid:** `{colors.danger}` border plus a 3px danger ring at 20%; the message sits
  under the field in 12px danger text.
- **Placeholder:** `{colors.ash}`. Never use a placeholder as a label.
- **Textarea:** same chrome, `min-h` 64px, content-sized growth, 12px padding.

**Select / dropdown** — identical chrome to `{components.text-input-dense}` with a 12px
chevron at the right and 28px between the label and the chevron. The menu is a
`{colors.surface}` popover with a hairline, `{rounded.lg}`, 4px padding, and 28px rows that
highlight with `{colors.surface-soft}`. There are no native `<select>` elements in the
console chrome.

**Checkbox** — `{components.checkbox}` is a 16px square, `{rounded.xs}` (4px),
`{colors.hairline-strong}` border, `{colors.surface}` fill;
`{components.checkbox-checked}` is an `{colors.ink}` fill with a white 14px check. The hit
area is expanded invisibly by 12px on each side.

**Radio / segmented control** — 6px-radius segments; the selected segment gets a
`{colors.surface}` fill with a hairline, the track is `{colors.surface-soft}`.

**Label** — 12px,`{typography.label-md}`, `{colors.ink}`, 6px above its control. Required
markers are a `{colors.danger}` asterisk; help text is 12px `{colors.mute}` under the field.

### Status

**`{components.status-dot}`** — 6px, `{rounded.full}`, filled with the status colour,
followed by one word in `{typography.caption-md}` at `{colors.mute}`:

| State            | Dot     | Word         |
| ---------------- | ------- | ------------ |
| Streaming / live | success | `Live`       |
| Reconnecting     | warning | `Connecting` |
| Paused / idle    | stone   | `Paused`     |
| Failed           | danger  | `Failed`     |

The word is never coloured and the dot is never outlined. When space is genuinely too
narrow (a 48px collapsed rail), the dot may stand alone only if a tooltip carries the word.

**`{components.status-pill}`** — 24px, `{rounded.full}`, transparent fill, 1px border in the
status colour at 40%, dot + word inside. Used for the deployment environment in the top bar
and nowhere else.

**`{components.badge-count}`** — 20px tall, `{rounded.sm}`, `{colors.surface-soft}` fill,
12px / 530 `{colors.mute}` text, 8px horizontal padding. Counts only (rows, tabs, queues).
Labels are never badges; a label is `{typography.label-md}` text.

### Tables

- **Header row** (`{components.table-header}`): 36px, `{colors.canvas}` fill, 1px bottom
  rule, labels in `{typography.label-md}` at `{colors.mute}`, left aligned; sortable
  columns gain a 12px chevron on hover.
- **Body row** (`{components.table-row}`): `{colors.surface}`, 1px bottom rule, 8px
  vertical and 12px horizontal padding (32px nominal height, taller when a cell wraps),
  14px text.
- **Hover:** `{colors.surface-soft}` at 60% — a tint, not a solid block.
- **Selected:** `{colors.surface-soft}` solid.
- **Id column:** mono, 12px, `{colors.mute}`, with a copy affordance that appears on row
  hover.
- **Numeric columns:** right aligned, `tabular-nums`.
- **Live updates:** an inserted row flashes `{colors.surface-soft}` for ~700ms; an updated
  row flashes only the changed cells. The flash fades out with a transition, never blinks.
- **Sticky header** inside a scrolling grid; the header must not scroll under the page
  header.
- Empty table: the header row stays, the body is replaced by an empty-state block
  (`{components.empty-state}`).

### Cards and panels

**`{components.card}`** — `{colors.surface}`, 1px `{colors.hairline}`, `{rounded.lg}`,
16px padding,
title in `{typography.section-title}`, optional description in `{typography.caption-md}`
`{colors.mute}`. Cards are stacked with 16px gaps and are never nested more than one level.

**Settings card** — same shell, but the header row carries the title on the left and its
single action on the right; the control (radio group, key list, input) sits 12px below the
description. This is the Convex settings pattern and the console keeps it.

**`{components.list-panel}`** — the fixed left column of list–detail pages; no radius, no
border on the outer edge, one 1px rule on the right.

**`stat-card`** — hairline rectangle (not a rounded card): 12px label in `{colors.mute}`,
24px `{typography.metric-lg}` value with `tabular-nums`, optional 12px hint below.

### Page header

`{typography.page-title}` title, optional one-line description, actions right aligned and
32px tall. The bottom rule is optional: pages whose first block is a toolbar or a grid omit
it (`bordered={false}`) so two hairlines do not stack.

### Dialogs and sheets

**Dialog** (`{components.dialog}`) — centred, `w-[min(56rem, 100vw - 2rem)]`,
max-height 85vh, `{rounded.xl}`, `{colors.surface}`, hairline border, 16px padding, 16px
gap between header / body / footer.
Title in `{typography.section-title}`, description in 12px `{colors.mute}`. The body
scrolls; the footer stays pinned with the destructive action on the left and the primary on
the right. Clicking the scrim closes; long forms require an explicit cancel.

**Sheet** — right-side panel, full height, hairline left rule, 16px padding. The primitive
defaults to 3/4 viewport width capped at 24rem; the data inspector overrides it to
`min(26rem, 100vw)`. Used below 1600px and for mobile navigation. A sheet never contains
another sheet.

**Popover / dropdown** — `{colors.surface}`, hairline, `{rounded.lg}`, 4px padding, rows
28px, opened 4px from its trigger.

### Empty states

A bordered `{colors.surface}` block with `{rounded.lg}` and 24px padding, centred content:

1. a 40px `{rounded.lg}` `{colors.surface-soft}` tile holding a 20px stroke icon in
   `{colors.mute}`;
2. a one-line title in `{typography.section-title}`;
3. one sentence of explanation in `{typography.caption-md}` `{colors.mute}`;
4. at most two actions, rendered as accent text links (not buttons).

No illustration, no ASCII art, no "Coming soon" placeholders. If a block is loading, show
a skeleton with the real layout's shape instead of a spinner.

### Code, JSON and logs

**`{components.code-block}`** — `{colors.surface-soft}` block, hairline, `{rounded.sm}`,
12px padding, mono at 12px / 1.6.
JSON is syntax-neutral (ink text, mute punctuation); log lines keep a mono timestamp column
in `{colors.stone}` and a level dot using the status colours. Long ids and lines scroll
horizontally with a thin scrollbar rather than wrapping mid-token — except log messages,
which wrap.

### Command search and shortcuts

**`{components.kbd}`** — 18px tall, `{rounded.xs}`, `{colors.surface}` fill,
`{colors.hairline-strong}` border, 11px mono at `{colors.mute}`, 4px horizontal padding.
Shortcut hints appear inside the command search and in menus; they are never the only way to
reach an action.

### Alerts

In-page callout: hairline border, `{rounded.md}`, 12px padding, 14px text, a 16px status
icon. `destructive` uses a danger border at 30%, danger text, and 10% danger fill;
`warning` mirrors it with amber. Both are inline blocks, never fixed toasts. A connection
loss covers the content area with a centred panel and a blurred scrim, keeping the rail
usable so the user can still navigate or sign out.

## Page patterns (Convex parity)

| Convex surface                                                                          | Console implementation                                                             |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Top bar with team / project switcher, deployment pill, "Find anything", avatar          | `{components.topbar}` at 48px, exactly these four clusters                         |
| Left rail: Health, Data, Schema, Functions, Files, Schedules, Logs, + History, Settings | `nav rail`, same order and grouping, 156px, collapse at the bottom                 |
| Data: table list panel + sortable grid + Add action                                     | list panel 20rem, page header carries `Add` and the row menu; inspector at ≥1600px |
| Functions: function list + detail with metrics and logs                                 | list panel 22rem, detail uses tabs (Metrics / Logs / Run) inside the page          |
| Settings: sub-nav column + stacked cards (General, Deploy Keys, Danger)                 | 14rem sub-nav + `{components.card}` stack, one primary action per card             |
| Empty states ("There are no tables here yet")                                           | `{components.empty-state}` block, accent text links, no illustration               |
| Floating run-function button bottom-right                                               | 40px round ink button, offset 16px, hides while a dialog is open                   |

## Do's and Don'ts

### Do

- Set UI text in Inter and reserve mono for code artefacts, ids, JSON and logs.
- Separate layers with 1px `{colors.hairline}` rules; reach for a surface step before a
  new border.
- Use `{colors.accent}` for focus, links and selection only — never as a fill.
- Show status as a 6px dot plus one muted word.
- Keep controls at 24 / 28 / 32 / 36 / 40px and make every control in a row agree.
- Give a page exactly one primary button; make everything else outline or ghost.
- Use `tabular-nums` on anything that updates live.
- Follow the Convex skeleton (top bar → rail → list panel → detail) so operators keep their
  muscle memory.
- Prefer a skeleton that mirrors the final layout over a centred spinner.
- Write destructive confirmations with the object's name in mono and the verb in ink.

### Don't

- Don't reintroduce the marketing palette: no cream `#fdfcfc`, no warm ink `#201d1d`, no
  Berkeley Mono body text.
- Don't set prose, labels, nav or buttons in mono.
- Don't bring back ASCII markers (`[+]`, `[x]`, `[ok]`, `[..]`) or emoji icons.
- Don't add drop shadows, gradients, glassmorphism or decorative background imagery.
- Don't colour a status word with its status colour; the dot carries the colour.
- Don't exceed a 12px radius, and don't round table rows or panels.
- Don't put a coloured pill, badge or accent fill on a button to signal priority.
- Don't nest cards, and don't put a card inside a list panel.
- Don't use 20px/28px/40px spacing inventions — stay on the 4px scale.
- Don't fork page chrome per page: the top bar and rail are single components.

## Responsive behavior

### Breakpoints

| Name  | Width  | Changes                                                                               |
| ----- | ------ | ------------------------------------------------------------------------------------- |
| `sm`  | 640px  | Page padding 16 → 24px; page header actions stop wrapping; tables scroll horizontally |
| `md`  | 768px  | Rail becomes permanent (desktop shell); mobile top bar with the page title disappears |
| `lg`  | 1024px | List panel becomes a fixed column; below it, the list and detail are separate screens |
| `xl`  | 1280px | Settings sub-nav moves into its 14rem column; chart grids go 3-up                     |
| `3xl` | 1600px | Data page shows the 26rem inspector column instead of a sheet                         |

### Collapsing strategy

- **Navigation:** full rail → 48px icon rail (manual collapse, remembered in a cookie) →
  sheet on phones triggered from the top bar.
- **List–detail:** fixed list + detail → list _or_ detail (list first; selecting a row pushes
  the detail with a back affordance).
- **Tables:** horizontal scroll inside the table container instead of squeezing columns;
  the page never scrolls sideways.
- **Settings sub-nav:** vertical column → wrapping chip row above the content.
- **Page header:** title above a wrapping toolbar; the title truncates with a tooltip
  rather than pushing actions off-screen.
- **Dialogs:** full width minus 16px margins, max-height 85vh, body scrolls.

### Touch targets

Every control reaches at least 32px effective height, and 44px where the platform expects
it (mobile nav rows, table action buttons get an invisible expanded hit area). Checkboxes
expand to 40px through padding.

## Motion

- Durations: 120ms for colour and opacity, 150ms for popovers and sheets, 200ms for the
  rail collapse. Nothing runs longer than 200ms except the 700ms live-update flash.
- Easing: `ease-out` for entrances, `linear` for the rail width.
- Motion is limited to opacity, transform and background colour. Never animate layout
  height, table rows or numbers.
- `prefers-reduced-motion: reduce` removes every transition except the focus ring and the
  live-update flash (which becomes a static tint removed on the next tick).

## Accessibility

- Focus is always visible: 1px accent border plus a 1px accent ring, on every interactive
  element, including table rows and nav items.
- Icons carry `aria-hidden`; icon-only buttons carry an `aria-label` or a tooltip whose
  text is also the accessible name.
- Status is never colour-only: the dot is paired with a word, or with a tooltip when
  space collapses.
- Tables are real `<table>` elements with `<thead>` / `<th scope>`; the copy and
  screen-reader behaviour of native tables is why the dashboard does not virtualise them.
- Dialogs trap focus, close on Escape, and return focus to their trigger.
- The minimum text size is 11px and the minimum interactive height is 28px; body copy is
  never below 12px at any breakpoint.

## Iteration guide

1. Change the token in `packages/ui/src/styles/globals.css` first; never hardcode a hex,
   px radius or font name inside a component.
2. Keep this file and the CSS in sync in the same change; a token without a CSS variable
   (or the reverse) is a review failure.
3. Reach for an existing `@vultro/ui` component (button, input, dialog, sheet, table, card,
   badge, chart, skeleton, alert, sidebar, tooltip) before writing a new one.
4. When a new component is genuinely needed, express it with the existing vocabulary —
   hairline + surface step + one of the radius steps + Inter/mono discipline — before
   adding a token.
5. Check every new surface against the density table: 28–32px controls, 32–36px rows,
   16–24px padding.
6. Verify both themes. Dark mode is a first-class theme, so a component that only looks
   right on `#fafafa` is unfinished.
7. Verify the four states (rest, hover, focus, active, disabled) and the empty, loading and
   error variants of anything that fetches.

## Known gaps

- **The devtools overlay** (`packages/devtools/src/client.ts`) keeps its own mono-on-warm-
  neutral palette on purpose: it is an instrument panel injected into arbitrary host apps,
  not an app surface. It is the one intentional exception to this document.
- **`plays/play-custom-cloudflare`** still pins `color-scheme: light` even though dark mode is
  a first-class theme; the demo predates the dark theme and has not been re-checked.
- **The mobile connection indicator** in `apps/dashboard-self-hosted/src/components/app-shell.tsx`
  still renders `[ok]` / `[..]` text markers instead of the dot-plus-word pattern.
- **Charts** currently use an ad-hoc categorical palette (emerald + four oklch stops) rather
  than the `--chart-1..5` tokens; the tokens exist but the dashboard overrides them.
- **Hover states of the marketing site** are out of scope: this document covers product
  surfaces only. `opencode.ai` (cream canvas, Berkeley Mono, ASCII brackets) is a separate
  brand system and must not leak into the console.
- **Reduced-motion audit** has not been done for the data grid's live-update flash.
