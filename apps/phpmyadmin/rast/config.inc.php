<?php
/**
 * phpMyAdmin's settings in RAST (package `phpmyadmin`): the account's own
 * MySQL server (RAST's `mysql` app), signed in as its `root` with the
 * password RAST's MySQL keeps in the account's home folder, through the
 * server's socket there. RAST signs the account in; phpMyAdmin asks nothing.
 */

declare(strict_types=1);

$home = getenv('HOME') ?: '/nonexistent';
$mysql = $home . '/.local/share/rast-mysql';
$state = getenv('RAST_PHPMYADMIN_STATE') ?: $home . '/.local/share/rast-phpmyadmin';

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

$i = 1;
$cfg['Servers'][$i]['verbose'] = 'Your MySQL';
$cfg['Servers'][$i]['auth_type'] = 'config';
$cfg['Servers'][$i]['host'] = 'localhost';
$cfg['Servers'][$i]['socket'] = $client['socket'] ?? $mysql . '/mysqld.sock';
$cfg['Servers'][$i]['user'] = $client['user'] ?? 'root';
$cfg['Servers'][$i]['password'] = $client['password'] ?? '';
$cfg['Servers'][$i]['AllowNoPassword'] = false;
$cfg['Servers'][$i]['compress'] = false;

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
$cfg['ZeroConf'] = true;
$cfg['ExecTimeLimit'] = 600;
$cfg['LoginCookieValidity'] = 86400;

// The account's own settings, if it has any.
if (is_file($state . '/config.user.inc.php')) {
    include $state . '/config.user.inc.php';
}
