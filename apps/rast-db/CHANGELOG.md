# RAST DB Studio changelog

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
