<?php
/**
 * PHP's own web server runs phpMyAdmin for one RAST account (bin/rast-phpmyadmin):
 * only phpMyAdmin's pages and its scripts, styles and pictures are served,
 * none of its libraries, templates or setup.
 */

declare(strict_types=1);

$path = rawurldecode((string) parse_url((string) ($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH));
$prefix = '/phpmyadmin/';
if ($path === '/phpmyadmin') {
    header('Location: /phpmyadmin/');
    http_response_code(308);
    return true;
}
$rest = strncmp($path, $prefix, strlen($prefix)) === 0 ? substr($path, strlen($prefix)) : null;
$served = $rest !== null
    && strpos($rest, '..') === false
    && strpos($rest, "\0") === false
    && strpos($rest, '\\') === false
    && (
        $rest === ''
        || preg_match('#^(index|url|show_config_errors|js/messages)\.php$#', $rest) === 1
        || preg_match('#^(js|themes)/[A-Za-z0-9_./@+-]+\.(js|mjs|css|png|svg|gif|jpe?g|ico|webp|woff2?|ttf|eot|map|json)$#', $rest) === 1
        || in_array($rest, ['favicon.ico', 'robots.txt'], true)
    );
if ($served) {
    return false;
}
http_response_code(404);
header('Content-Type: text/plain');
echo "Not found\n";
return true;
