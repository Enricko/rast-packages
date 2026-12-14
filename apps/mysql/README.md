# MySQL

Each account's own MySQL server, as an App Center package (`mysql`, desktop
app id `mysql`). The window switches the server on and off, says how
programs in Terminal and VS Code connect, and opens phpMyAdmin (the
`phpmyadmin` package) when it is installed.

It needs RAST 0.13.4 and Docker (App Center → Docker).

## How RAST runs it

RAST runs `bin/rast-mysql serve <socket>` in a container of the account's,
the way it runs VS Code: the account's home folder, no capabilities, a
read-only system, no network unless the account is an administrator's, and
the CPU, memory and process limits of Control Panel → App resources. Unlike
VS Code it is not stopped when its window closes: it keeps running while the
account has it switched on, and RAST starts it again after a restart.

Everything of the server is in the account's home folder, below
`~/.local/share/rast-mysql/`:

| Path | What |
| --- | --- |
| `data/` | the databases (MySQL's data directory) |
| `mysqld.sock` | where programs connect; the server listens on no TCP port |
| `client.cnf` | `[client]` options: that socket, `root` and its password (readable by the account only) |
| `conf.d/*.cnf` | the account's own server options, read last |
| `mysqld.log` | the server's log |

The first start creates the data directory with one account, `root` at
`localhost`, and a password made up then and kept in `client.cnf`. So every
account has a server of its own that no other account can reach: other
accounts cannot read its socket or its files, and there is no port.

Connect from Terminal or VS Code with the socket and that file:

```
mysql --defaults-file=~/.local/share/rast-mysql/client.cnf
```

The `mysql` client in the package is at `/opt/rast-mysql/mysql/bin` inside
the server's container only; in Terminal, use one installed there, or connect
from your program's own MySQL library (the window has examples for PHP,
Python and Node.js).

Changing root's password (in phpMyAdmin or with `ALTER USER`) makes
`client.cnf` wrong, and phpMyAdmin with it: put the new password in
`client.cnf` too.

## The package

`package.py build` takes MySQL's own build for Ubuntu 24.04 (8.4 LTS) from
MySQL's APT repository, repo.mysql.com: it checks the repository's index
(`InRelease`) against MySQL's signature with the release key pinned in
`mysql-release-key.asc` (fingerprint
`BCA4 3417 C3B4 85DD 128E  C6D4 B7B3 B788 A8D3 785C`), and each `.deb`
against the SHA-256 that signed index lists. It keeps the server, the usual
client tools, MySQL's own libraries and plugins and the server's messages and
character sets, and adds the libraries of the Ubuntu packages MySQL depends
on (from Ubuntu's own signed archive), since RAST's containers do not have
them all. The workflow runs `package.py smoke` in RAST's own container image
(`src/sandbox` at the pinned RAST commit), as an account's user with the
package mounted read-only, the way RAST runs it.

`upstream.json` holds the MySQL version; the package's version is MySQL's,
with `build` as a fourth number for a change to RAST's own part. A tag
`mysql-v<version>` releases it (`.github/workflows/mysql.yml`).

New MySQL releases come by themselves: `databases-upstream.yml` looks every
hour, builds and runs a newer one, sets it in `upstream.json` on main,
releases it and updates the catalog, so App Center offers the update.

```
python3 -I package.py check
python3 -I -m unittest discover -s . -p "test_*.py"
scripts/build-ui.sh <RAST checkout>          # the window
python3 -I package.py build ../../pkg/mysql  # on Ubuntu 24.04
python3 -I package.py smoke ../../pkg/mysql
```
