---
name: 菁仕工作台
description: Teacher and coordinator workspace for months, lessons, marks and follow-ups, built as stock shadcn/ui blocks in light mode.
colors:
  ink: "#0a0a0a"
  primary: "#171717"
  primary-hover: "#262626"
  primary-fg: "#fafafa"
  text-secondary: "#404040"
  muted-fg: "#737373"
  ring: "#a3a3a3"
  border: "#e5e5e5"
  nav-active: "#ededed"
  nav-hover: "#f0f0f0"
  muted: "#f5f5f5"
  sidebar: "#fafafa"
  background: "#ffffff"
  good: "#1d4ed8"
  good-deep: "#1e3a8a"
  good-border: "#bfdbfe"
  good-bg: "#eff6ff"
  warn: "#854d0e"
  warn-border: "#fde047"
  warn-bg: "#fefce8"
  bad: "#c2410c"
  count-fg: "#9a3412"
  count-bg: "#ffedd5"
typography:
  headline:
    fontFamily: "Geist, -apple-system, PingFang SC, Hiragino Sans GB, Microsoft YaHei, sans-serif"
    fontSize: "24px"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.025em"
  month-title:
    fontFamily: "Geist, -apple-system, PingFang SC, Hiragino Sans GB, Microsoft YaHei, sans-serif"
    fontSize: "18px"
    fontWeight: 600
    letterSpacing: "-0.01em"
  title:
    fontFamily: "Geist, -apple-system, PingFang SC, Hiragino Sans GB, Microsoft YaHei, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.25
  body:
    fontFamily: "Geist, -apple-system, PingFang SC, Hiragino Sans GB, Microsoft YaHei, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
    fontFeature: "tnum"
  body-strong:
    fontFamily: "Geist, -apple-system, PingFang SC, Hiragino Sans GB, Microsoft YaHei, sans-serif"
    fontSize: "14px"
    fontWeight: 500
    lineHeight: 1.5
  small:
    fontFamily: "Geist, -apple-system, PingFang SC, Hiragino Sans GB, Microsoft YaHei, sans-serif"
    fontSize: "13px"
    fontWeight: 400
  label:
    fontFamily: "Geist, -apple-system, PingFang SC, Hiragino Sans GB, Microsoft YaHei, sans-serif"
    fontSize: "12px"
    fontWeight: 500
rounded:
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "10px"
  xl: "14px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  section: "40px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-fg}"
    typography: "{typography.body-strong}"
    rounded: "{rounded.md}"
    padding: "0 16px"
    height: "36px"
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
  button-outline:
    backgroundColor: "{colors.background}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "0 16px"
    height: "36px"
  button-outline-hover:
    backgroundColor: "{colors.muted}"
  button-ghost-hover:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.ink}"
  button-sm:
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "32px"
  input:
    backgroundColor: "{colors.background}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "36px"
  card:
    backgroundColor: "{colors.background}"
    rounded: "{rounded.xl}"
    padding: "20px 24px"
  tabs-list:
    backgroundColor: "{colors.muted}"
    rounded: "{rounded.lg}"
    padding: "3px"
    height: "36px"
  tab-active:
    backgroundColor: "{colors.background}"
    textColor: "{colors.ink}"
    height: "30px"
    padding: "0 10px"
  tab-inactive:
    textColor: "{colors.text-secondary}"
  nav-item:
    textColor: "{colors.text-secondary}"
    rounded: "{rounded.sm}"
    padding: "0 8px"
    height: "32px"
  nav-item-hover:
    backgroundColor: "{colors.nav-hover}"
    textColor: "{colors.ink}"
  nav-item-active:
    backgroundColor: "{colors.nav-active}"
    textColor: "{colors.ink}"
  nav-count:
    backgroundColor: "{colors.count-bg}"
    textColor: "{colors.count-fg}"
    rounded: "{rounded.sm}"
    size: "20px"
  badge-secondary:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "0 8px"
    height: "22px"
  status-good:
    backgroundColor: "{colors.good-bg}"
    textColor: "{colors.good}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "0 8px 0 6px"
    height: "22px"
  status-warn:
    backgroundColor: "{colors.warn-bg}"
    textColor: "{colors.warn}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "0 8px 0 6px"
    height: "22px"
  status-bad:
    backgroundColor: "{colors.bad}"
    textColor: "{colors.background}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "0 8px 0 6px"
    height: "22px"
  status-none:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.text-secondary}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "0 8px 0 6px"
    height: "22px"
  status-upcoming:
    backgroundColor: "{colors.background}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "0 8px 0 6px"
    height: "22px"
  mark-select:
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "0 6px 0 28px"
    height: "30px"
  calendar-event:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "4px 8px"
  calendar-event-done:
    backgroundColor: "{colors.good-bg}"
    textColor: "{colors.good-deep}"
---

# Design System: 菁仕工作台

## Overview

**Creative North Star: "The Stock Workbench"**

A working shadcn/ui dashboard, built from the official blocks at their stock sizes: the same flat sidebar shell as 学业规划 (docs/学业规划.html), Card, Badge, Table, Tabs, Sheet. The user chose this world on purpose. Its value is familiarity: people know where everything is before they notice any styling. Nothing is hand-rolled where a stock block exists. The craft is in exact spacing and in how state reads.

Density is set for an operator. Body text is 14px, table rows are about 40px, the main column is capped at 1280px, and cards are white on a pale gray sidebar ground. The palette is fully neutral except for one state vocabulary: blue for done, yellow for needs attention, solid orange for act now, gray for absent. Because the owner is red-green color-blind, every state color comes with a drawn icon, so state reads in grayscale too. Light mode only. No dark variables exist and none should be written.

The copy is Chinese and terse, with no explanatory sublabels. The layout does the explaining.

**Key Characteristics:**
- Flat sidebar shell shared with 学业规划: a #fafafa sidebar with a 1px right border, a two-line brand (菁仕教育 / product name), and a white page. Both products must read as one product.
- Neutral shadcn tokens. The only hue is the four-state palette.
- Every state chip carries a drawn icon (check circle, alert circle, warning triangle, dashed circle, ban, clock).
- Stock component sizes: 36px buttons and inputs, 22px badges, 32px nav rows.
- Geist with PingFang SC, tabular numerals everywhere.

## Colors

The palette is neutral shadcn plus a four-state scale borrowed from Tailwind blue, yellow and orange. Red and green are left out on purpose.

### Primary
- **Near-Black Ink** (`primary`): filled buttons, selected chips and the brand square. On hover it lightens to `primary-hover`.

### Status (the only hues in the system)
- **Done Blue** (`good`, on `good-bg` with `good-border`): finished lessons, positive marks, an "in study" stage. `good-deep` is the bold lesson name on a completed calendar event.
- **Attention Yellow** (`warn`, on `warn-bg` with `warn-border`): marks that need watching, such as fewer lessons, pause or ending.
- **Act-Now Orange** (`bad`, solid fill, white text): the only filled state. Use it for observe, change teacher, and anything that needs action this month.
- **Count Peach** (`count-fg` on `count-bg`): pending-count pills in the sidebar nav. The meaning is in the number.

### Neutral
- **Ink** (`ink`): all primary text, table cells and headers.
- **Secondary Text** (`text-secondary`): nav labels, inactive tabs, definition-list terms, calendar second lines. This is the default quiet text.
- **Muted Foreground** (`muted-fg`): descriptions, placeholders, breadcrumbs, and the "not judged" state only.
- **Ring Gray** (`ring`): input focus border, checkbox stroke, out-of-month day numbers, and the dashed outline on upcoming events.
- **Hairline** (`border`): card, table, input and sheet borders, and the 1px dividers.
- **Muted Fill** (`muted`): tab track, secondary badges, the neutral calendar event, and the hover fill on outline and ghost buttons.
- **Sidebar Ground** (`sidebar`): the shell ground, table header row, row hover, out-of-month days, and card footers.
- **Paper** (`background`): the page, cards, inputs, and active tabs.

### Named Rules
**The Shape-With-Color Rule.** A state color never appears alone. Every good, warn, bad, none, cancelled or upcoming state is drawn with its icon: check circle, alert circle, warning triangle, dashed circle, ban, clock. A grayscale screenshot must still read.

**The No Red-Green Rule.** Positive is blue and urgent is orange. Do not add red or green as state colors.

**The Less-Gray Rule.** Use `muted-fg` (#737373) only for descriptions and empty or unset values. Quiet body text uses `text-secondary` (#404040). The owner rejected v8 for too much faint gray.

## Typography

**Body Font:** Geist (with -apple-system, PingFang SC, Hiragino Sans GB, Microsoft YaHei)

**Character:** Stock shadcn type: one family, sizes that step by small amounts, and weight 500/600 for emphasis instead of size. Chinese text falls through to PingFang SC.

### Hierarchy
- **Headline** (600, 24px, 1.2, -0.025em): the page title and the student name on a profile. One per page.
- **Month Title** (600, 18px, -0.01em): month headers in the monthly record stream.
- **Title** (600, 16px, 1.25): card titles, sheet titles, section titles.
- **Body** (400, 14px, 1.5, tabular numerals): table cells, breadcrumbs, form text, buttons (at 500).
- **Small** (13px): the secondary line under a name, todo sub-lines, calendar weekday headers, table footers.
- **Label** (500, 12px): badges, nav counts, nav group labels, calendar events.

### Named Rules
**The Weight-Not-Size Rule.** Emphasis inside a block uses weight 500. Do not add a new size. Only the 24px headline sits outside the 12–18px band.

## Layout

The shell is the one 学业规划 uses. A 256px sidebar on the `sidebar` ground with a 1px right border; brand row 48px (logo, 菁仕教育, product name below in 12px muted); nav rows 32px with counts as plain 12px numbers at the right. The page is white, with a sticky 48px header (breadcrumb only) and a 24px-padded main column capped at 1152px. Colors are the zinc palette (#09090b, #71717a, #e4e4e7, #f4f4f5, #18181b). Each page goes in this order: headline with actions, an optional toolbar (search 240px wide, month stepper, tabs), then the working card (calendar or table).

Spacing follows a 4px rhythm: 4 / 8 / 12 / 16 / 24, with 20px card-header and headline gaps, 28px above section titles, and 40px between months. Grids of cards use `auto-fit` (minmax 300px for info cards, 220px for record tiles) with 16px gaps.

Below 760px the sidebar becomes a wrapped row at the top with a bottom border, main padding drops to 16px, two-column definition lists stack, and tab lists scroll horizontally.

## Elevation & Depth

The surfaces are flat and layered by tone: white surfaces sit on a #fafafa ground, separated by a 1px hairline and the stock shadcn hairline shadow. Larger shadows appear only on things that float above the page: menus, the sheet and toasts.

### Shadow Vocabulary
- **Hairline** (`box-shadow: 0 1px 2px rgba(0,0,0,.05)`): cards, outline buttons, inputs, month stepper, calendar.
- **Active Tab** (`box-shadow: 0 1px 2px rgba(0,0,0,.08), 0 0 0 1px rgba(0,0,0,.03)`): the selected tab trigger.
- **Menu** (`box-shadow: 0 4px 12px rgba(0,0,0,.08)`): the account dropdown.
- **Toast** (`box-shadow: 0 8px 24px rgba(0,0,0,.1)`): bottom-right toast.
- **Sheet** (`box-shadow: -10px 0 30px rgba(0,0,0,.08)`): the right-side Sheet, on a 50% black overlay.
- **Focus Ring** (`box-shadow: 0 0 0 3px rgba(163,163,163,.35)`): inputs and note fields on focus, with the border changing to `ring`.

### Named Rules
**The Float-Only Rule.** Only a surface that overlays the page gets a shadow larger than the hairline.

## Shapes

Corners are gently rounded and nest by size. The big containers (cards, calendar) use 14px. Mid surfaces (tab track, table wrapper, toast, sheet blocks, drop zones) use 10px. Controls (buttons, inputs, selects, chips, menus, avatar squares) use 8px. Small marks (badges, nav rows, calendar events, nav counts, icon tiles) use 6px. Checkboxes use 4px. The tab trigger uses 7px so it sits inside its 10px track.

Borders are a 1px `border` hairline. A dashed line has exactly two meanings: an upcoming lesson (dashed `ring` outline) and the divider above an AI suggestion. Icons are Lucide-style strokes at 2px width with round caps: 16px by default, 12–13px inside badges and marks.

## Components

### Buttons
- **Shape:** 8px corners, 36px tall, 16px side padding, 14px weight-500 label, icon gap 8px.
- **Primary:** near-black fill with off-white text. Hover moves to `primary-hover`.
- **Outline:** paper fill, hairline border and hairline shadow. Hover fills with `muted`.
- **Ghost:** no fill. Hover fills with `muted`.
- **Sizes:** sm 32px (12px padding), xs 28px (13px text), icon 32×32.
- **Disabled:** 50% opacity, no pointer events.

### Badges and Status Badges
- **Badge (secondary / outline):** 22px tall, 6px corners, 12px weight-500. Use it for plain categories (stage, field type, counts). It has no state color.
- **Status Badge:** the signature component. 22px, padding 0 8px 0 6px, a 12px drawn icon followed by the label. Variants: good (blue tint, check circle), warn (yellow tint, alert circle), bad (solid orange with white text, warning triangle), none (muted fill, dashed circle), cancelled (muted fill, ban), upcoming (paper with hairline, clock). The same component is used for lessons, gaps and marks.
- **Icon-only Status Badge:** a 22×22 square with only the icon. It shows per-lesson mastery in a row with 3px gaps, and the label goes in the title tooltip.

### Mark Select
A native select styled as a status badge. It is 30px tall with 8px corners. A 13px state icon is absolutely positioned 9px from the left, and the text is indented 28px. Fill and border follow the same good/warn/bad/secondary scale. Unset values show a dashed border, a dashed-circle icon, and `muted-fg` text. In compact course lists it is 28px tall with 12px text.

### Cards / Containers
- **Corner Style:** 14px.
- **Background:** paper on the sidebar ground, with a hairline border and hairline shadow.
- **Header:** padding 20px 24px 0, 16px weight-600 title, 14px `muted-fg` description 4px below.
- **Body:** padding 16px 24px 20px. Flush bodies run tables and persona strips edge to edge.
- **Footer:** 12px 24px with a top hairline. The judgment footer sits on the sidebar ground with matching bottom corners.

### Tables
40px header row on the sidebar ground, with ink headers at weight 500. Cells are padded 10px 12px with tabular numerals. Row hover uses the sidebar ground and the selected row uses `muted`. The wrapper has 10px corners. The table footer is 13px `text-secondary` on the sidebar ground. A name cell shows a weight-500 name over a 13px secondary line, without wrapping.

### Inputs / Fields
36px tall (32px in the toolbar search), 8px corners, hairline border and shadow, `muted-fg` placeholder. Focus changes the border to `ring` and adds a 3px soft gray ring. Checkboxes are 16px with 4px corners and a `ring` stroke.

### Tabs
A `muted` track 36px tall with 10px corners and 3px padding. Triggers are 30px tall with 7px corners, 14px weight 500, and `text-secondary`. The active trigger is paper and ink with the Active Tab shadow. Counts sit inline at 12px `muted-fg`.

### Navigation
Sidebar rows are 32px with 6px corners, 14px `text-secondary` text, and a 16px icon. Hover uses `nav-hover` and active uses `nav-active` with ink text at weight 500. Group labels are 12px weight 500 `muted-fg`. Pending counts are 20px Count Peach pills, hidden when empty. The account row at the bottom is 48px. The brand is a 32px near-black square with the character 菁 and a 14px weight-600 name.

### Calendar
A 7-column month grid inside a 14px card. Weekday headers are 13px on the sidebar ground, and days are at least 116px tall (84px when compact). Events are 6px-cornered blocks with 12px text, a bold first line and a `text-secondary` second line, each with a 12px leading icon. Variants: done (blue tint, `good-deep` name), absent (`nav-hover` gray), upcoming (paper with a dashed `ring` outline), cancelled (transparent, struck through, `muted-fg`), meeting (transparent, plain). The legend repeats each variant as a 12px swatch.

### Sheet
A right-side panel 480px wide (720px for the wide variant), with a hairline left border and the Sheet shadow, over a 50% black overlay. It slides in over .25s ease. Header padding is 20px 24px 16px with a 16px weight-600 title, and the footer padding is 16px 24px. Inner blocks sit on the sidebar ground with 10px corners.

## Do's and Don'ts

### Do:
- **Do** take the stock shadcn block before building anything custom: the shared sidebar shell, Card, Badge, Table, Tabs, Sheet at their published sizes.
- **Do** show state with a Status Badge or Mark Select and its drawn icon. Use the same icon for the same state on lessons, gaps and marks.
- **Do** keep blue = done, yellow = attention, solid orange = act now, gray = absent.
- **Do** use tabular numerals on every number, date and count.
- **Do** keep quiet text at `text-secondary` (#404040). Reserve `muted-fg` for descriptions and unset values.

### Don't:
- **Don't** use color alone for state. No colored dots, bars or tinted badges without an icon. v8's status dots were rejected as unreadable.
- **Don't** introduce red or green state colors.
- **Don't** write dark-mode variables or styles. The system is light only.
- **Don't** drop cards for a loose borderless sheet, and don't hand-roll pill chips in place of stock Badge and Tabs.
- **Don't** add explanatory sublabels or helper captions under titles and controls.
- **Don't** use glyph or emoji icons. Icons are inline 2px-stroke SVG.
