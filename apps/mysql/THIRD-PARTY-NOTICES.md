# Third-party notices — MySQL

`mysql/` is MySQL Community Server (Linux - Generic, minimal), unmodified but
for the files left out (see `package.py`), Copyright (c) 2000, 2025, Oracle
and/or its affiliates, under the GNU General Public License, version 2, with
the Universal FOSS Exception, version 1.0 (`licenses/mysql.txt`, which also
lists the licences of the parts MySQL includes). MySQL is a registered
trademark of Oracle and/or its affiliates; this package is not made or
endorsed by Oracle. MySQL's source code is at
https://dev.mysql.com/downloads/mysql/ (Source Code).

`lib/` holds these unmodified libraries of Ubuntu 24.04 (their licences are in
`licenses/`):

| Library | Ubuntu package | License |
| --- | --- | --- |
| libaio.so.1 (Ubuntu's libaio.so.1t64) | libaio1t64 | LGPL-2.1-or-later |
| libnuma.so.1 | libnuma1 | LGPL-2.1-only |

The window (`ui/`) is built with RAST's frontend (MIT License, Copyright (c)
2026 Enricko Putra Hartono and RAST contributors) at the commit named in
`rast-commit.txt`, and has no packages of its own.
