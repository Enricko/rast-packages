# RAST DB Studio

A database studio for RAST's App Center (package `rast-db`, app `db`):
PostgreSQL, MySQL, MariaDB and SQLite, and the servers that speak their
protocols (CockroachDB, TimescaleDB, Supabase, Neon, TiDB, PlanetScale,
Aurora).

The window has two parts:

- **My databases**, for every account given the app: RAST runs `bin/rast-db
  serve <socket>` for the account alone, in its own container with its home
  folder (RAST 0.14.2 and later, `/api/dbstudio/mine`). Its connections are
  kept in `~/.local/share/rast-db`; its MySQL from App Center is connected by
  itself, and App Center's PostgreSQL starts with a click as a server of the
  account's own (`src/my_postgres.rs`, `~/.local/share/rast-postgres`); SQLite
  files and saved backups live in its home folder.
- **This server**, for administrators: the package's app server
  (`/api/db`), with the server's own MySQL and PostgreSQL.

Go to a table (Ctrl+K) searches the tables of both parts.

- **Connections**: host and port, a socket, or a SQLite file; through an SSH server
  (password or private key, trust on first use of the server's key); TLS
  from `disable` to `verify-full` with CA and client certificates; a type
  (production asks before changes), read-only, folders. The server's own
  MySQL and PostgreSQL come in with **This server**.
- **SQL editors**: coloured SQL, completion of tables and columns, run the
  selection, the statement at the cursor or the script, results per
  statement, EXPLAIN plans, history.
- **Data**: rows sorted, searched, paged and edited in place; structure;
  new tables; export CSV/JSON/SQL; CSV import; ER diagrams.
- **Administration**: databases, users and their access, backups and
  restores (`pg_dump`/`psql`, `mysqldump`/`mysql`, SQLite file copies),
  saved to and taken from File Station.

## Layout

| Path | What |
| --- | --- |
| `src/` | The server (`bin/rast-db`): axum on RAST's app socket, sqlx pools, russh tunnels |
| `ui/` | The window (TypeScript on RAST's window SDK v1) |
| `ui-tests/` | Tests of the window's pure modules (SQL text, CSV, ER layout, Go to a table) |
| `scripts/build-ui.sh` | Type-checks, tests and bundles the window with a RAST checkout |
| `scripts/package.sh` | Builds the package archive by hand, as the workflow does |
| `scripts/third-party.py` | Writes `THIRD-PARTY-NOTICES.md` from `Cargo.lock` |

## Build and test

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
scripts/build-ui.sh <RAST checkout at rast-commit.txt> ui-build
```

## Backups need the database's tools

Backups and restores run `pg_dump`/`psql` and `mysqldump`/`mysql` (or the
MariaDB names) from the system's packages: RAST runs the server program in a
sandbox that shows `/usr`. RAST DB Studio picks the PostgreSQL tools of the
server's major version, or the nearest newer one (Ubuntu and Debian:
`apt install postgresql-client-18`, `apt install mysql-client`).

A restore is a job of its own (`src/restore.rs`): `POST
/backups/<id>/restore` answers at once, `GET /restores` and the live event
`restores` say how far it is, and `GET /busy` tells RAST that the account's
program has work to finish before it stops.

## Release

Bump `version` in `Cargo.toml`, add notes to `CHANGELOG.md`, push the tag
`rast-db-v<version>`. The `rast-db` workflow builds x86_64 and aarch64
archives, attests them and publishes the release; the catalog workflow
lists it.
