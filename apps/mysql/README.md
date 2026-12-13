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

`package.py build` downloads MySQL's own Linux build (8.4 LTS, "Linux -
Generic", glibc 2.28, x86-64, minimal) from cdn.mysql.com and checks its
signature with MySQL's release key, pinned in `mysql-release-key.asc`
(fingerprint `BCA4 3417 C3B4 85DD 128E  C6D4 B7B3 B788 A8D3 785C`). It keeps
the server, the client tools, their libraries and the server's messages, and
adds the two libraries MySQL is linked with that Ubuntu 24.04 has under other
names (`libaio.so.1`, `libnuma.so.1`, from Ubuntu's own packages).
`package.py smoke` runs the laid out server as RAST does, for a made-up home
folder.

`upstream.json` holds the MySQL version; the package's version is MySQL's,
with `build` as a fourth number for a change to RAST's own part. A tag
`mysql-v<version>` releases it (`.github/workflows/mysql.yml`).

```
python3 -I package.py check
python3 -I -m unittest discover -s . -p "test_*.py"
scripts/build-ui.sh <RAST checkout>          # the window
python3 -I package.py build ../../pkg/mysql  # on Ubuntu 24.04
python3 -I package.py smoke ../../pkg/mysql
```
