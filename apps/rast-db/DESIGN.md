---
name: RAST DB Studio
description: A database window you jump through, not dig through, built only from RAST's own tokens.
colors:
  surface: "#20262e"
  surface-2: "#29323d"
  surface-3: "#333c47"
  surface-inset: "#1b2027"
  surface-hover: "#2d3641"
  bg-elev: "#20262e"
  text: "#e8edf3"
  text-dim: "#b3bdc9"
  text-faint: "#9aa8b6"
  border: "#3b4551"
  border-strong: "#4a5563"
  border-subtle: "#333c47"
  accent: "#7cb3f4"
  ok: "#46c07d"
  warning: "#e6b25c"
  danger: "#ef7d7d"
  sql-keyword: "#c4b5fd"
  sql-string: "#86efac"
  sql-number: "#fcd34d"
  sql-quoted: "#67e8f9"
  sql-param: "#f9a8d4"
typography:
  home-title:
    fontFamily: "Inter, Segoe UI, system-ui, sans-serif"
    fontSize: "18px"
    fontWeight: 650
    letterSpacing: "-0.01em"
  page-title:
    fontFamily: "Inter, Segoe UI, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 650
  view-title:
    fontFamily: "Inter, Segoe UI, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 650
  section-title:
    fontFamily: "Inter, Segoe UI, system-ui, sans-serif"
    fontSize: "13.5px"
    fontWeight: 650
  body:
    fontFamily: "Inter, Segoe UI, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
  row-name:
    fontFamily: "Inter, Segoe UI, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 560
  segment:
    fontFamily: "Inter, Segoe UI, system-ui, sans-serif"
    fontSize: "12.8px"
    fontWeight: 560
  small:
    fontFamily: "Inter, Segoe UI, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    fontFeature: "\"tnum\""
  label:
    fontFamily: "Inter, Segoe UI, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 600
  code:
    fontFamily: "JetBrains Mono, ui-monospace, Menlo, Consolas, monospace"
    fontSize: "13px"
    lineHeight: "19px"
  cell-edit:
    fontFamily: "JetBrains Mono, ui-monospace, Menlo, Consolas, monospace"
    fontSize: "12px"
rounded:
  badge: "4px"
  sm: "5px"
  segment: "6px"
  md: "7px"
  segmented: "9px"
  lg: "10px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "18px"
components:
  bar:
    backgroundColor: "{colors.surface-2}"
    height: "44px"
    padding: "0 8px"
  jump-field:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    height: "30px"
    padding: "0 64px 0 32px"
  jump-list:
    backgroundColor: "{colors.bg-elev}"
    rounded: "{rounded.lg}"
    padding: "4px"
  jump-item:
    rounded: "{rounded.md}"
    height: "34px"
    padding: "0 10px"
  segmented:
    backgroundColor: "{colors.surface-2}"
    rounded: "{rounded.segmented}"
    padding: "3px"
  segment:
    textColor: "{colors.text-dim}"
    typography: "{typography.segment}"
    rounded: "{rounded.segment}"
    padding: "4px 12px"
  segment-active:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
  tab:
    textColor: "{colors.text-dim}"
    height: "34px"
    padding: "0 6px 0 12px"
  tab-active:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
  section-rows:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.lg}"
  row:
    textColor: "{colors.text}"
    height: "48px"
    padding: "7px 14px 7px 12px"
  grid-header:
    backgroundColor: "{colors.surface-2}"
    textColor: "{colors.text-dim}"
    height: "31px"
    padding: "0 10px"
  grid-cell:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    typography: "{typography.small}"
    height: "29px"
    padding: "0 10px"
  engine-badge:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text-dim}"
    rounded: "{rounded.badge}"
    height: "16px"
    padding: "0 4px"
---

# Design System: RAST DB Studio

## Overview

**Creative North Star: "The Jump Field"**

One field, centred in the bar, reaches any table in My databases or This server; Enter opens it and its rows fill the window. Everything else stays out of the way: the tree is a drawer (Ctrl+B), not a permanent third of the screen; home is plain sections of rows; SQL is the button beside the field. The window is a citizen of RAST: every colour, radius, shadow and control comes from RAST's tokens and controls, so it follows the user's theme (dark by default, light) and accent without a line of its own.

The grid is the product. Sticky headers on the raised surface, row numbers pinned on the left, a filler column so the lines run to the edge, figures right-aligned in tabular numerals, NULL in faint italics. The current cell is boxed only while the grid has focus; editing turns a cell into a mono input with a 2px accent border; a saved cell glows green once and settles.

Rejected: the permanent connection tree, cards and tiles, dashed placeholder boxes, eyebrow labels above titles, hex colours outside SQL highlighting.

**Key Characteristics:**
- One centred "Go to a table" field (Ctrl+K) with a grouped, keyboard-driven list.
- Sections of rows in solid bordered boxes, as in RAST's Control Panel.
- Accent only for focus, the active tab's underline, selection, sort marks and the primary action.
- Green, amber and red only for state.
- Dense, low-text, sentence case, positive wording.

## Colors

All colours are RAST's theme tokens (`tokens.css`); values above are the dark theme with the default ocean accent, and `:root[data-theme="light"]` swaps every one of them.

### Primary
- **Accent** (`--accent`, the user's chosen accent): focus rings, the active tab's 2px underline, the jump field's focus border and `--accent-ring` halo, `--selection` backgrounds, sort marks and matched letters (`--accent-text`), the primary button, ER edges.

### Neutral
- **Surface** (`--surface`): the grid, tab bodies, row boxes, the jump field.
- **Surface 2** (`--surface-2`): the bar, grid headers and row numbers, segmented-control tracks.
- **Surface 3** (`--surface-3`): the current row's number, tags, completion kind chips.
- **Surface inset** (`--surface-inset`): home and page backgrounds, the tab row, the tree drawer, the place switch track inside the bar.
- **Text / dim / faint** (`--text`, `--text-dim`, `--text-faint`): names, details and labels, placeholders and NULL.
- **Borders** (`--border`, `--border-subtle`, `--border-strong`): box edges, row and cell dividers, hover and scrollbar thumbs.

### State
- **Ok / Warning / Danger** (`--ok`, `--warning`, `--danger` with their `-soft` and `-border` pairs): connection kind dots (development, test, production), primary-key icons (warning), the production tab's red underline, errors, the saved-cell glow.

### SQL highlighting
- **Keyword / String / Number / Quoted / Param** (`--rdb-kw`, `--rdb-str`, `--rdb-num`, `--rdb-quoted`, `--rdb-param`): the only hex values the window owns, defined per theme on `.rdb`, used only by `.rdb-t-*` spans in the SQL editor.

### Named Rules
**The Borrowed Palette Rule.** A colour that is not a RAST token does not exist in this window, except the five SQL highlighting variables.

**The Accent Means Here Rule.** Accent marks where the user is or what they will do next (focus, active tab, selection, primary action); it never decorates.

## Typography

**Body Font:** `--font-sans` (Inter, then Segoe UI and system-ui) for everything people read. **Mono Font:** `--font-mono` (JetBrains Mono) only for SQL, values being edited, history SQL and error boxes.

### Hierarchy
- **Home title** (650, 18px, -0.01em): the part's name on home (My databases, This server).
- **Page title** (650, 16px): a database or server page.
- **View title** (650, 15px): a table's name above its rows.
- **Section title** (650, 13.5px): Recent tables, Databases, Connections, Columns, Indexes, Foreign keys; RAST's `.syn-section-title` size.
- **Body** (400, 13px, `--font-size`): rows, lists, the jump field. Row and table names at 560.
- **Small** (12px, `--font-size-sm`): grid cells, details, counts, page info; figures always `tabular-nums`.
- **Label** (600, 11px, `--font-size-xs`): jump list group names, column designer heads; plain sentence case, never uppercase tracked.

## Layout

- **Skeleton:** bar (44px, grid `1fr | minmax(220px, 480px) | 1fr`, the jump field centred) over a frame: the tree drawer (260px, min 200px, 5px splitter) when shown, then the tab row (34px tabs, 38px home tab) and the body.
- **Home:** one column, max 820px, centred (`padding: 28px max(24px, (100% - 820px)/2) 32px`), sections 18px apart, title to box 8px.
- **Pages:** `18px 20px 24px` padding; Structure max 960px with 18px between sections.
- **Table view:** a 48px head (title, Rows/Structure, search, paging), then the grid filling the rest; panes pad `10px 12px 12px`.
- **SQL editor:** toolbar, editor (min 120px, 45%), results.
- **Rhythm:** RAST's gaps (4, 8, 12, 18px); rows 48px, grid cells 29px, headers 31px, jump items 34px.
- **Narrow windows** (`@container rast-stage`, max 760px): the bar's field takes the middle column, the Ctrl K hint hides, the drawer narrows to 210px, home pads 20px 16px. Minimum window 640 x 420.

## Elevation & Depth

Flat with tonal layering: inset for backgrounds, surface for content, surface-2 for chrome. Shadows come only from RAST's tokens.

**Shadow Vocabulary**
- `--shadow-sm`: the active segment and the tree toggle when on.
- `--shadow-popover`: the jump list and SQL completion list.
- Focus: `outline: 2px solid var(--focus-ring)` (offset -2px); the jump field adds `0 0 0 3px var(--accent-ring)`; the current cell uses `inset 0 0 0 2px var(--focus-ring)`.

## Shapes

Gentle RAST radii: 10px (`--radius-lg`) for row boxes, the jump list and Structure sections; 7px (`--radius`) for the jump field, grid frame and jump items; 9px track with 6px segments for segmented controls (the Control Panel's `.syn-tabs`); 4px for engine badges and keycaps; 999px only for tags. Lines are 1px solid; nothing is dashed.

## Components

### Bar
Tree toggle (30px icon button, raised with `--shadow-sm` when on), the place switch, the jump field, then SQL and More on the right. The place switch shows This server only for administrators.

### Segmented tabs
My databases / This server, Rows / Structure, result tabs and dialog strips: a `--surface-2` track (inset in the bar), 3px padding, 2px gap; segments 4px 12px at 12.8px/560 in `--text-dim`; hover to `--text`; active on `--surface` with `--shadow-sm`. Colour and background ease 150ms.

### Jump field and list
Search icon at left, Ctrl K keycap at right (hidden while open). Hover strengthens the border; focus turns it accent with a 3px ring. The list drops 6px below on `--bg-elev`, 440px max, groups by place with 11px labels; each item: 22px icon, name (matched letters in `--accent-text`, bold), "database · connection" path, and "N rows" / "database" / "connection" at the end in tabular numerals. Arrow keys move a `--selection` highlight, Enter opens the table as a tab, Escape closes.

### Tab strip
Home tab (icon only) then one tab per open table, max 230px, ellipsis. Hover `--surface-hover`; active on `--surface` with a 2px accent underline inset 8px (red for a production connection). Close button fades in on hover, focus and the active tab. Enter activates, Delete closes.

### Sections of rows
A section title (h3, optional ghost actions on the right) over a solid box (`--border`, 10px radius, `--surface`). Rows: 46px lead (icon or engine badge), name and detail, end text (counts, kind dot, status). Clickable rows hover to `--surface-hover`. Empty state: one solid box with a sentence and exactly one primary action (a second action, when present, is a plain button). Loading: three pulsing skeleton bars.

### Engine badge
"PG", "MySQL", "SQLite" at 10px/650 in `--text-secondary` on `--surface`, 1px `--border`, 4px radius. Same for every engine: identity is the word, not a colour.

### Tree drawer
Hidden by default; Ctrl+B or the toggle shows it, sliding in 180ms. 26px nodes with a rotating chevron twisty, Filter field on top; system databases fold under one "System databases" node with a count tag. Arrow keys walk and expand nodes.

### Grid
- **Header:** sticky, `--surface-2`, 600 weight; a full-cell sort button with an accent chevron when sorted; primary-key columns carry a warning-coloured key icon.
- **Row numbers:** sticky left, `--text-faint`, tabular; the current row's number on `--surface-3`.
- **Cells:** 29px, 10px side padding, ellipsis past 420px; figures right-aligned in tabular numerals; NULL as faint italic "NULL"; a filler column runs the lines to the right edge.
- **Current:** only while the grid has focus: the row tinted 6% accent, the cell on `--selection` boxed by a 2px inset focus ring.
- **Editing:** a mono 12px input, 2px accent border, square corners, `--bg-elev`.
- **Saving:** text dims to `--text-dim`.
- **Saved:** a 900ms fade from `--ok-soft` with an `--ok-border` inset line.

### Structure
Columns, Indexes and Foreign keys as sections with counts, each a solid box holding a headed list (`th` in 12px `--text-dim`, rows divided by `--border-subtle`).

### Motion
State changes only, 150-250ms on `cubic-bezier(0.2, 0, 0, 1)`: colour and background 150ms, jump list drop 150ms (4px), drawer slide 180ms (10px), loading fade 200ms; the saved glow is the one 900ms exception. `prefers-reduced-motion: reduce` turns every animation and transition off.

### Copy
Positive wording (say what is offered, never "no/can't"), sentence case, low text: short names, one sentence under a home title, counts with units ("3 rows", "2 tables", "1 database").

### Keyboard
| Keys | Where | Does |
|---|---|---|
| Ctrl+K | anywhere | focus Go to a table and open its list |
| Ctrl+] | anywhere | new SQL editor |
| Ctrl+B | anywhere but the SQL editor | show or hide the tree |
| Arrows, Ctrl+Arrows, Home, End, PageUp/Down | grid | move the current cell (ArrowUp from row 1 goes to search) |
| Enter or F2 | grid | edit the current cell |
| Enter / Tab / Escape | editing a cell | save / save and move right / cancel |
| Ctrl+C | grid | copy the current cell (when no text is selected) |
| Shift+F10 or Menu | grid, tree | row or node menu |

## Do's and Don'ts

### Do:
- **Do** take every colour from RAST's tokens; use hex only for the five `--rdb-*` SQL highlighting variables.
- **Do** lay pages out as sections of rows in solid 1px `--border` boxes with 10px radius.
- **Do** give each empty state one sentence and one primary action.
- **Do** keep the current-cell box tied to `:focus-within` on the grid.
- **Do** set every figure in `tabular-nums` with its unit ("12 rows").
- **Do** keep motion to 150-250ms state changes and switch it off under reduced motion.
- **Do** reuse RAST's `.btn`, `.input` and the Control Panel's segmented-tab and section shapes.

### Don't:
- **Don't** use cards, tiles or dashed placeholder boxes.
- **Don't** make the tree permanent; it stays a drawer behind Ctrl+B.
- **Don't** use hex colours outside SQL highlighting, or colour engines differently.
- **Don't** put eyebrow labels or uppercase tracked kickers above titles.
- **Don't** use the accent for decoration, or state colours for anything but state.
- **Don't** write negative copy ("No tables", "Can't connect"); say what is there or offered.
