# RAST DB Studio changelog

## 0.4.1

- **Restores run by themselves**: a restore starts at once and goes on in the
  server, however long it takes (a request of more than about 100 seconds
  ended with "Request failed (524)" behind Cloudflare while the restore went
  on unseen). The Backups page has a **Restores** list: how far each one is,
  live, with Stop, and the database's own message when one fails. Adding a
  dump from Files works the same way.
- **Restore into a database that has tables**: the dialog says what is there
  and asks. **Replace everything in it** empties the database first, so
  tables made by another version of an app are out of the way (MySQL stopped
  at "Failed to add the foreign key constraint"), and **Back up what is there
  first** keeps the old content as a backup. With PostgreSQL the whole
  restore, emptying included, is one transaction. A database that is not
  there yet is made.
- An error says why: a database's own message reaches the window behind
  Cloudflare, where it read "Request failed (502)", and a server of this
  computer that is stopped is named at once, not after eight seconds.
- Restores into the account's own MySQL leave the binary log out, and a dump
  of another engine is recognised when it is added.

## 0.4.0

- My databases: every account given the app has databases of its own. RAST
  runs RAST DB Studio for the account alone, in its own container (RAST
  0.14.2 and later), with its connections kept in its home folder
  (`~/.local/share/rast-db`, private to it). The account's MySQL from App
  Center is connected by itself, SQLite files open from the home folder,
  backups are saved there, and servers on the network are reached by
  administrators' accounts. This server's databases stay with
  administrators, in their own part of the window.
- A new window: a bar with Go to a table (Ctrl+K: every table of every
  connection, by name; `db.table` narrows to one database), My databases /
  This server, a SQL editor and More. Open tables sit in tabs and fill the
  window; with none open, the part's home lists recent tables, its databases
  and its connections. The tree slides in from the left (Ctrl+B), with a
  server's system databases folded into one row.
- Rows: a current cell moved with the arrow keys, Enter or F2 to change it
  in place (Enter keeps it, Tab keeps it and moves on, Escape leaves it),
  Ctrl+C to copy it; row numbers, sticky headers, figures aligned right.
- MySQL over a socket on the same computer signs in with
  caching_sha2_password (TLS on the socket).
- MySQL's DECIMAL, DATETIME, TIMESTAMP, DATE, TIME and YEAR values show as
  their values in rows and results (they showed as `<DECIMAL>` and the like).
- A SQL run that changes a database refreshes the open tables of that
  database in every window.
- The window follows RAST's theme, light and dark, and keeps its tabs,
  recent tables and part with the window.
- Tabularis / DBeaver-style workbench tools: left Activity Rail, expandable
  tree columns and indexes (`>` expands, single-click opens detail), Saved
  Queries bookmarks, live auto-refresh, structured column filters, in-grid
  Find (`Ctrl+F`), column visibility picker, transposed wide-table view,
  column statistics, docked resizable Row & Cell Inspector with JSON tree,
  inline foreign-key quick-jump (`↗`), staged batch-edit mode with SQL
  preview, live DDL and schema CRUD (add/edit/rename/drop columns, create/drop
  indexes, drop foreign keys, rename/duplicate/truncate tables), SQL formatter
  (`Ctrl+Shift+F`), and Bar/Line SVG charts on SQL results.

## 0.3.0

- Connections reach a database on another server through an SSH tunnel (a
  password or a private key; the server's key is remembered at the first
  connection) and check TLS with `disable` … `verify-full`, a CA certificate
  and a client certificate.
- A connection has a type (development, test, production: production asks
  before every change), a read-only switch and a folder in the tree.
- SQL editors in tabs: coloured SQL, table and column names completed from
  the database (Ctrl+Space), Ctrl+Enter runs the selection or the statement
  at the cursor, Ctrl+Shift+Enter the whole script with a result tab per
  statement, Ctrl+Shift+E shows the plan (EXPLAIN).
- Users and rights: PostgreSQL roles and MySQL accounts, their passwords,
  and read / read-write / all access to a database.
- Backups with `pg_dump` and `mysqldump` (or a copy of a SQLite file),
  restored into any connection of the same engine, saved to File Station or
  brought in from there.
- ER diagrams of a database, and CSV import into a table or a new one.
- Connections are kept open between requests and closed after 10 idle
  minutes.
- Column defaults in the table designer are passed as values only.
- The package is built and released by rast-packages (`rast-db-v*` tags).

## 0.2.0

- The server's own MySQL and PostgreSQL are added as connections when the
  window first opens; a tree of connections, databases and tables; a table
  designer; truncate and drop; databases made in one click.

## 0.1.0

- Browse and edit rows, inspect columns, indexes and foreign keys, run SQL
  with history, manage databases, and export CSV, JSON and SQL.
