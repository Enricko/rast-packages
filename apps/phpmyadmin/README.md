# phpMyAdmin

phpMyAdmin for each account's own MySQL server, as an App Center package
(`phpmyadmin`, desktop app id `phpmyadmin`). It needs the `mysql` package
(App Center → MySQL), RAST 0.13.4 and Docker.

## How RAST runs it

Opening the window starts the account's MySQL server if it is off, then runs
`bin/rast-phpmyadmin serve <socket>` in a container of the account's, the way
RAST runs VS Code (the account's home folder, no capabilities, a read-only
system, no network unless the account is an administrator's, the limits of
Control Panel → App resources), and shows it at `/phpmyadmin/` behind RAST's
sign-in. When the account's last phpMyAdmin window closes, RAST stops it; the
MySQL server keeps running.

- phpMyAdmin runs in PHP's own web server, on a free port of the container's
  loopback, passed through to the socket RAST connects to. The web server
  serves phpMyAdmin's pages, scripts, styles and pictures and nothing else
  (`rast/router.php`): not its libraries, templates, settings or setup pages.
- It signs in to the account's MySQL server as `root`, through its socket and
  with the password in `~/.local/share/rast-mysql/client.cnf`
  (`rast/config.inc.php`). RAST has signed the person in, so phpMyAdmin asks
  for nothing, and only that account's server is reachable.
- Its sessions, secret and temporary files are in
  `~/.local/share/rast-phpmyadmin/`. The account's own phpMyAdmin settings can
  go in `config.user.inc.php` there.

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
