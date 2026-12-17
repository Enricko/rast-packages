---
version: 1
slug: "ui-index-ts"
primary_target: "ui/index.ts"
related_targets: ["ui/table-view.ts","ui/sql-editor.ts"]
---

# RAST DB Studio window

- Scope: the whole RAST DB Studio window (ui/), both parts: My databases (every account given the app) and This server (administrators).
- Mode: Operate.
- Audience: developers on RAST, beside VS Code or Terminal; administrators for This server.
- Job: browse and edit rows first; SQL one click away; structure, diagram, users, backups, history behind it.
- Constraints: RAST's window SDK v1 and tokens (dark and light), 640x420 minimum, dialogs within the window, positive wording, live updates, keyboard throughout.
- Open decisions: none.

## Direction contract

THESIS: A database window you jump through, not dig through: one "Go to a table" field reaches any table in My databases or This server, and the rows fill the window. It refuses the category default, a permanent connection tree eating a third of the screen.

OWN-WORLD: RAST's own tokens and nothing else: a --surface-2 top bar with one centred jump field, a --border-subtle tab strip, the grid on --surface with sticky --surface-2 headers, --accent only for focus, the active tab's underline, selection and the primary action; --ok, --warning, --danger only for state. --font-sans for everything people read, tabular numerals for numbers, --font-mono only for SQL and values being edited. Sections and rows, never cards.

STORY: A developer opens the window, sees their recent tables and databases as rows, presses Ctrl+K, types "cust", presses Enter: customers' rows fill the window. They double-click a cell, change it, press Enter, and every open window shows the change. SQL is the button beside the field.

FIRST VIEWPORT: Top bar (40px): tree toggle, place switch (My databases / This server, the second for administrators), the jump field (Ctrl+K) in the middle, SQL and a More menu on the right. Below, tabs of open tables, then the grid at full width with its search, sort and paging. With no tab open: Recent tables and each place's databases as rows.

FORM: Jump to any table; position 7 of my seven grounded structures (the dealt lead); seed:6c788761b32a8910. Signature move: the jump list, grouped by place, database › table with row counts, keyboard all the way, opening the table as a tab in 150ms.

FINISH: "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"
