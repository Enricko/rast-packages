# PostgreSQL

PostgreSQL as an App Center runtime (`postgresql`, App Center → Developer
tools): official PostgreSQL, built here from postgresql.org's source, one
channel per major version, installed side by side under
`/var/lib/rast/packages/runtimes/postgresql/<version>/`. It needs
RAST 0.14.1.

## What it holds

`bin/` has `psql`, `pg_dump`, `pg_dumpall`, `pg_restore`, `pg_isready`,
`createdb`, `dropdb`, `createuser`, `dropuser`, `initdb`, `pg_ctl`,
`postgres`, `pg_basebackup`, `pg_upgrade`, `pgbench`, `vacuumdb`,
`reindexdb`, `clusterdb` and `pg_config`; the default version's reach
Terminal and VS Code on `PATH`. `lib/` and `share/` hold libpq, the server's
modules and the contrib extensions (pgcrypto, uuid-ossp, pg_stat_statements,
hstore, citext, pg_trgm, postgres_fdw and the others). `include/` and
`pg_config` let extensions and drivers build against it.

A server of your own:

```sh
initdb -D ~/pgdata -U postgres --auth=scram-sha-256 --pwprompt
pg_ctl -D ~/pgdata -l ~/pgdata/server.log -o "-k /tmp -p 5433" start
psql -h /tmp -p 5433 -U postgres
pg_ctl -D ~/pgdata stop
```

RAST installs the programs and leaves a server made with them to you: you
start, stop and upgrade it. `pg_upgrade` from the newer version moves a data
folder to a new major version.

## How it is built

`package.py build <version> <dir>` downloads
`postgresql-<version>.tar.bz2` from ftp.postgresql.org, checks it against the
SHA-256 postgresql.org publishes beside it, and builds it unchanged with
OpenSSL, readline, zstd, lz4 and libuuid (`--without-icu`, `--without-llvm`,
`--without-libxml`). Every program and library finds `lib/` through an
`$ORIGIN` path, so the folder works wherever RAST puts it, and the build
fails if anything loads a library from the system beyond the C library and
the ones every distribution with OpenSSL 3 has (Ubuntu 22.04 and newer,
Debian 12 and newer).

`package.py smoke <dir> <version>` runs it as a person would: `initdb`, a
server on a socket in a temporary folder, `psql`, the extensions, `pg_dump`
and a reload of the dump, then a clean stop. The workflow runs it on the
build runner and in RAST's Terminal sandbox image as an account's uid.

## Releases

[postgresql.yml](../../.github/workflows/postgresql.yml) builds x86_64 and
aarch64 on Ubuntu 22.04 and publishes `postgresql-v<version>` with
`postgresql-<version>-linux-<arch>.tar.gz`, `SHA256SUMS` and build-provenance
attestations. Each hour
[databases-upstream](../../.github/workflows/databases-upstream.yml) asks
`package.py newest` for the newest version of each channel postgresql.org
still supports and releases those without a release yet; the catalog
workflow then lists them, so App Center offers the update. A version can
also be released by hand (Actions → PostgreSQL → Run workflow) or by pushing
the tag `postgresql-v<version>`.

The channels are `packages.postgresql.channels` in
[catalog.config.json](../../catalog.config.json); a channel added there is
built at the next hourly run.

## License

PostgreSQL is under the PostgreSQL License; its `COPYRIGHT` file is in each
archive. This folder's scripts are under the repository's
[license](../../LICENSE).
