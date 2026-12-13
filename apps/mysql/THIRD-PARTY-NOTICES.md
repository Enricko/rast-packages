# Third-party notices — MySQL

`mysql/` is MySQL Community Server, from MySQL's own packages for Ubuntu
24.04 (repo.mysql.com), unmodified but for the files left out (see
`package.py`), Copyright (c) 2000, 2025, Oracle and/or its affiliates, under
the GNU General Public License, version 2, with the Universal FOSS Exception,
version 1.0 (`licenses/mysql.txt` and `licenses/mysql-copyright.txt`, which
also list the licences of the parts MySQL includes). MySQL is a registered
trademark of Oracle and/or its affiliates; this package is not made or
endorsed by Oracle. MySQL's source code is at
https://dev.mysql.com/downloads/mysql/ (Source Code).

`lib/` holds the unmodified libraries of the Ubuntu 24.04 packages MySQL's
packages depend on, such as libaio1t64 and libnuma1 (LGPL-2.1), libssl3t64
(Apache-2.0), zlib1g (Zlib) and libzstd1 (BSD-3-Clause), taken when the
package is built; each package's copyright file is in `licenses/`, which is
the record of what a release holds. Their source code is in Ubuntu's archive
(`apt-get source <package>`).

The window (`ui/`) is built with RAST's frontend (MIT License, Copyright (c)
2026 Enricko Putra Hartono and RAST contributors) at the commit named in
`rast-commit.txt`, and has no packages of its own.
