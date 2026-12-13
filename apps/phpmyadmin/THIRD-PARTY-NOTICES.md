# Third-party notices — phpMyAdmin

`www/phpmyadmin/` is phpMyAdmin, unmodified but for the files left out (see
`package.py`) and RAST's `config.inc.php`, Copyright (c) phpMyAdmin
contributors, under the GNU General Public License, version 2 or later
(`licenses/phpmyadmin.txt`). The libraries phpMyAdmin includes are in its
`vendor/` and `js/vendor/` folders, under their own licences. phpMyAdmin's
source code is at https://github.com/phpmyadmin/phpmyadmin. This package is
not made or endorsed by the phpMyAdmin project.

`php/` holds PHP 8.3 and these unmodified files of Ubuntu 24.04's packages
(each package's copyright file is in `licenses/`):

| Ubuntu package | What | License |
| --- | --- | --- |
| php8.3-cli, php8.3-common, php8.3-mysql, php8.3-mbstring, php8.3-xml, php8.3-zip, php8.3-opcache | PHP and its extensions | PHP-3.01 (and Zend-2.0 for the Zend Engine) |
| libargon2-1 | libargon2.so.1 | CC0-1.0 or Apache-2.0 |
| libbz2-1.0 | libbz2.so.1.0 | bzip2-1.0.6 |
| libgcc-s1, libstdc++6 | libgcc_s.so.1, libstdc++.so.6 | GPL-3.0 with the GCC Runtime Library Exception |
| libicu74 | libicuuc.so.74, libicudata.so.74 | Unicode-3.0 and others |
| liblzma5 | liblzma.so.5 | public domain (0BSD) |
| libonig5 | libonig.so.5 | BSD-2-Clause |
| libpcre2-8-0 | libpcre2-8.so.0 | BSD-3-Clause |
| libsodium23 | libsodium.so.23 | ISC |
| libssl3t64 | libssl.so.3, libcrypto.so.3 | Apache-2.0 |
| libxml2 | libxml2.so.2 | MIT |
| libzip4t64 | libzip.so.4 | BSD-3-Clause |
| zlib1g | libz.so.1 | Zlib |

The list is made when the package is built (`package.py`, `ubuntu_php`); the
build's own `licenses/` folder is the record. The source code of each is in
Ubuntu's archive (`apt-get source <package>`).

The window (`ui/`) is built with RAST's frontend (MIT License, Copyright (c)
2026 Enricko Putra Hartono and RAST contributors) at the commit named in
`rast-commit.txt`, and has no packages of its own.
