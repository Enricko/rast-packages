# phpMyAdmin

phpMyAdmin for each account's own MySQL server and, for administrators, for
the MySQL the whole server uses, as an App Center package (`phpmyadmin`,
desktop app id `phpmyadmin`). It needs RAST 0.13.4, Docker and one of the two:
the `mysql` package (App Center → MySQL → For each account) or, with RAST
0.13.5, the server's own MySQL or MariaDB (App Center → MySQL).

## How RAST runs it

With both servers there, a switch above phpMyAdmin chooses, and the window
opens the one shown last. Another app opens a database with the parameters
`{ server: "account" | "server", database }`.

Opening the window on the account's own MySQL starts that server if it is off.
RAST runs `bin/rast-phpmyadmin serve <socket>` in a container of the account's, the way
RAST runs VS Code (the account's home folder, no capabilities, a read-only
system, no network unless the account is an administrator's, the limits of
Control Panel → App resources), and shows it at `/phpmyadmin/` behind RAST's
sign-in. Should it end while a window is open (the server restarted), the
window starts it again and goes back to the page that was asked for. When the
account's last phpMyAdmin window closes, RAST stops it; the
MySQL server keeps running.

- phpMyAdmin runs in PHP's own web server, on a free port of the container's
  loopback, passed through to the socket RAST connects to. The web server
  serves phpMyAdmin's pages, scripts, styles and pictures and nothing else
  (`rast/router.php`): not its libraries, templates, settings or setup pages.
- It signs in to the account's MySQL server as `root`, through its socket and
  with the password in `~/.local/share/rast-mysql/client.cnf`
  (`rast/config.inc.php`). RAST has signed the person in, so phpMyAdmin asks
  for nothing.
- An administrator's signs in to the whole server's MySQL (`?server=2`) as
  `rast_admin_<account>`, a MySQL account RAST makes with a new password each
  time and locks when phpMyAdmin stops. RAST opens the socket in
  `/run/mysqld`, in this container only, and sends the password along with
  each request (`X-Rast-Server-Mysql`; it drops a browser's header of that
  name). A request knows the server it is for and no other.
- Its sessions, secret, uploads and temporary files are in the container's own
  `/tmp`: everything else the account runs shares its home folder, and could
  change what phpMyAdmin does there.
- It has no configuration storage: every `pma__…` table is off, and with them
  saved queries, history, designer pages and the like. phpMyAdmin takes those
  tables from any database that is open and runs the query kept there under a
  table's name when the table is shown. A web app can write in its own
  database, and phpMyAdmin's account may do everything. `smoke` plants such a
  query on both servers.

Like VS Code, phpMyAdmin is served on RAST's own address (it needs that to
run in RAST's window). RAST takes its own cookies and sign-in headers off the
requests it passes on, and accepts a change only from a page of its own
address.

## The package

`package.py build` downloads phpMyAdmin's release (`all-languages`) from
files.phpmyadmin.net and checks its signature with phpMyAdmin's release key,
pinned in `phpmyadmin-release-key.asc` (Isaac Bennetch, fingerprint
`3D06 A59E CE73 0EB7 1B51  1C17 CE75 2F17 8259 BD92`). It leaves out the setup
pages, the examples and the documentation's sources, and adds:

- `php/`: Ubuntu 24.04's PHP 8.3 (`php8.3-cli`), the extensions phpMyAdmin
  uses (mysqli, mbstring, xml, zip, opcache and others, in
  `php/extensions.txt`) and the libraries they are linked with, copied from
  Ubuntu's own packages, which must be installed from Ubuntu's archive where
  it builds. The workflow builds in an `ubuntu:24.04` container for that.
- `bin/rast-phpmyadmin`, `router.php` and `www/phpmyadmin/config.inc.php`.

`package.py smoke` runs the laid out package for a made-up home folder with a
MySQL server of its own (Ubuntu's `mysqld`): the pages answer, signed in, and
nothing else is served.

`upstream.json` holds the phpMyAdmin version; the package's version is
phpMyAdmin's, with `build` as a fourth number for a change to RAST's own
part (a new PHP from Ubuntu is one). A tag `phpmyadmin-v<version>` releases it
(`.github/workflows/phpmyadmin.yml`).

New phpMyAdmin releases come by themselves: `databases-upstream.yml` looks every
hour, builds and runs a newer one, sets it in `upstream.json` on main,
releases it and updates the catalog, so App Center offers the update.

```
python3 -I package.py check
python3 -I -m unittest discover -s . -p "test_*.py"
scripts/build-ui.sh <RAST checkout>                # the window
python3 -I package.py build ../../pkg/phpmyadmin   # on Ubuntu 24.04, PHP installed
python3 -I package.py smoke ../../pkg/phpmyadmin   # mysql-server-core-8.0 installed
```
