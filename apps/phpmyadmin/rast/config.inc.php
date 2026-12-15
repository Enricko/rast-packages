<?php
/**
 * phpMyAdmin's settings in RAST (package `phpmyadmin`). RAST has signed the
 * person in, so phpMyAdmin asks nothing. It opens one of two MySQL servers:
 *
 * 1. the account's own (RAST's `mysql` app), as its `root`, with the password
 *    RAST's MySQL keeps in the account's home folder, through its socket there;
 * 2. for administrators, the one the whole server uses (RAST 0.13.5): RAST
 *    opens its socket in /run/mysqld, which only this container sees, and
 *    sends the way in with each request.
 *
 * Each request knows the server it is for and no other: phpMyAdmin would turn
 * to its default server for one it does not know, and show or change the
 * wrong databases.
 */

declare(strict_types=1);

$home = getenv('HOME') ?: '/nonexistent';
$mysql = $home . '/.local/share/rast-mysql';
$state = getenv('RAST_PHPMYADMIN_STATE') ?: '/nonexistent';

/** client.cnf's [client] options (written by RAST's MySQL app). */
$client = [];
$section = '';
foreach (@file($mysql . '/client.cnf', FILE_IGNORE_NEW_LINES) ?: [] as $line) {
    $line = trim($line);
    if ($line === '' || $line[0] === '#' || $line[0] === ';') {
        continue;
    }
    if ($line[0] === '[' && substr($line, -1) === ']') {
        $section = trim(substr($line, 1, -1));
    } elseif ($section === 'client' && strpos($line, '=') !== false) {
        [$name, $value] = explode('=', $line, 2);
        $client[trim($name)] = trim($value);
    }
}

$secret = @file_get_contents($state . '/secret');
$cfg['blowfish_secret'] = is_string($secret) && strlen(trim($secret)) === 64
    ? hex2bin(trim($secret))
    : random_bytes(32);

// The same variable as in phpMyAdmin's Config::selectServer().
$i = ($_REQUEST['server'] ?? '') === '2' ? 2 : 1;
if ($i === 1) {
    $cfg['Servers'][$i]['verbose'] = 'Your MySQL';
    $cfg['Servers'][$i]['socket'] = $client['socket'] ?? $mysql . '/mysqld.sock';
    $cfg['Servers'][$i]['user'] = $client['user'] ?? 'root';
    $cfg['Servers'][$i]['password'] = $client['password'] ?? '';
} else {
    // "<user>:<password>" from RAST, which drops a browser's header of this
    // name. Closed, it sends none, and phpMyAdmin signs in to nothing.
    $way_in = explode(':', (string) ($_SERVER['HTTP_X_RAST_SERVER_MYSQL'] ?? ''), 2);
    $cfg['Servers'][$i]['verbose'] = "This server's MySQL";
    $cfg['Servers'][$i]['socket'] = '/run/mysqld/mysqld.sock';
    $cfg['Servers'][$i]['user'] = $way_in[0];
    $cfg['Servers'][$i]['password'] = $way_in[1] ?? '';
}
$cfg['Servers'][$i]['auth_type'] = 'config';
$cfg['Servers'][$i]['host'] = 'localhost';
$cfg['Servers'][$i]['AllowNoPassword'] = false;
$cfg['Servers'][$i]['compress'] = false;

// phpMyAdmin can keep bookmarks, settings and more in `pma__…` tables. It
// takes them from any database that is open, and runs the query kept there
// under a table's name when that table is shown. Others write in those
// databases (a web app in its own), and phpMyAdmin's account may do
// everything, so it has no such tables at all. Each one is off by itself:
// without ZeroConf and `pmadb` it would still look for them.
foreach (
    [
        'bookmarktable', 'relation', 'table_info', 'table_coords', 'pdf_pages', 'column_info', 'history', 'recent',
        'favorite', 'table_uiprefs', 'tracking', 'userconfig', 'users', 'usergroups', 'navigationhiding',
        'savedsearches', 'central_columns', 'designer_settings', 'export_templates',
    ] as $table
) {
    $cfg['Servers'][$i][$table] = false;
}
$cfg['ZeroConf'] = false;

// RAST serves phpMyAdmin at /phpmyadmin/ on its own address, behind its
// sign-in, and frames it in its window. The scheme is the page's: RAST
// passes no X-Forwarded-Proto on.
$origin = (string) ($_SERVER['HTTP_ORIGIN'] ?? $_SERVER['HTTP_REFERER'] ?? '');
$host = (string) ($_SERVER['HTTP_HOST'] ?? 'localhost');
if (preg_match('/^[A-Za-z0-9.\-]+(:\d+)?$/', $host) === 1) {
    $scheme = strncmp($origin, 'https://', 8) === 0 ? 'https' : 'http';
    $cfg['PmaAbsoluteUri'] = $scheme . '://' . $host . '/phpmyadmin/';
}
$cfg['AllowThirdPartyFraming'] = 'sameorigin';

$cfg['TempDir'] = $state . '/tmp';
$cfg['UploadDir'] = '';
$cfg['SaveDir'] = '';
$cfg['VersionCheck'] = false;
$cfg['SendErrorReports'] = 'never';
$cfg['ShowPhpInfo'] = false;
$cfg['ShowChgPassword'] = false;
$cfg['PmaNoRelation_DisableWarning'] = true;
$cfg['ExecTimeLimit'] = 600;
$cfg['LoginCookieValidity'] = 86400;
