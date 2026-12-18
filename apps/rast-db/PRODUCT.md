# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Developers on RAST** (primary, confirmed): people who build apps on a RAST
  server, in VS Code or Terminal, and open RAST DB Studio beside their code to
  look at and change their app's tables while they work. They use *My
  databases*: their own MySQL (the MySQL package), their own SQLite files,
  later their own PostgreSQL and server databases an administrator opens to
  them.
- **Administrators** of the RAST server: they also use *This server*: the
  server's own MySQL and PostgreSQL, other servers through SSH or TLS, users
  and privileges, backups.

## Product Purpose

A database client inside RAST's web desktop, like DBeaver: connect, browse and
edit rows, write SQL, see the structure, manage users and backups, without
installing anything. Success: a developer finds a row and changes a value in a
few clicks, and reaches SQL in one.

## Positioning

It lives inside the server it manages: it signs in to the server's own
databases by itself, reaches each person's own databases through RAST without
ports or passwords to copy, keeps each person's connections private to them,
and opens files through File Station.

## Operating Context

- A window on RAST's desktop (default 1160×740, as small as 640×420), often
  beside VS Code, Terminal or File Station; several windows may be open on one
  account and must stay in step live.
- Dark theme by default, light theme on request (`:root[data-theme="light"]`).
- Built on RAST's window SDK v1 (RAST's own `h()`, dialogs, menus, toasts,
  icons and file pickers).

## Capabilities and Constraints

- Engines: PostgreSQL, MySQL, MariaDB, SQLite, and servers that speak their
  protocols (CockroachDB, Timescale, Supabase, Neon, TiDB, PlanetScale,
  Aurora). No SQL Server or NoSQL.
- Rows: search, sort, paging, cell and row editing by primary key, add,
  delete, export (CSV, JSON, SQL), unified import (CSV, JSON/NDJSON, SQL dumps).
- SQL editor tabs and Visual Query Builder: run the statement at the cursor,
  the selection or the script; EXPLAIN; autocomplete from the schema; history;
  side-by-side split panes.
- Structure, new tables and databases, interactive ER diagram (SVG/PNG export).
- Users and privileges, backups and restores (administrators, server part).
- *My databases* runs per account in that account's container: no network
  for accounts that are not administrators.
- Main job (confirmed): **browse and edit rows** gets the first screen and the
  most space; SQL is one click away.

## Brand Commitments

- Same family as RAST's other windows (confirmed): RAST's colours, fonts,
  buttons and dark/light themes, with a calm, well-spaced layout of its own
  for databases.
- Calm and low in text; sections and rows rather than cards and tiles.
- Positive wording: say what is there and what to do, not what is missing.
- App dialogs open over their own window (`within: ctx.root`).
- Name: RAST DB Studio. Icon: `icons/rast-db.svg`.

## Evidence on Hand

No screenshots, testimonials or usage data. Demonstration data in tests is
synthetic (a shop with customers, orders and items).

## Product Principles

1. Rows first: the table a person works on fills the window.
2. Their own, kept apart: what one person saves stays theirs.
3. Familiar over clever: standard grids, menus, shortcuts and dialogs.
4. Live and honest: every change shows at once in every open window, and
   errors say what happened and what to do.

## Accessibility & Inclusion

Keyboard use throughout (tree, grid, editor, menus); visible focus; contrast
that holds in both themes.
