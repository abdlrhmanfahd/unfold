<?php
/**
 * WordPress configuration for Google Cloud Run.
 *
 * Supports:
 * - Zero-cost SQLite on a mounted Cloud Storage (GCS FUSE) volume by default.
 * - Optional external MySQL/TiDB/Cloud SQL when WORDPRESS_DB_HOST is set.
 * - Dynamic HTTPS detection behind Cloud Run's load balancer.
 * - Optional SMTP configuration via UNFOLD_SMTP_* environment variables.
 */

if ( isset( $_SERVER['HTTP_X_FORWARDED_PROTO'] ) && false !== strpos( strtolower( (string) $_SERVER['HTTP_X_FORWARDED_PROTO'] ), 'https' ) ) {
	$_SERVER['HTTPS'] = 'on';
}

$unfold_data_dir = getenv( 'UNFOLD_DATA_DIR' ) ?: '/mnt/unfold-data';

// Database: external MySQL if WORDPRESS_DB_HOST is set, otherwise SQLite drop-in.
$db_host = getenv( 'WORDPRESS_DB_HOST' ) ?: '';
if ( '' !== $db_host ) {
	define( 'DB_NAME', getenv( 'WORDPRESS_DB_NAME' ) ?: 'unfold' );
	define( 'DB_USER', getenv( 'WORDPRESS_DB_USER' ) ?: 'unfold' );
	define( 'DB_PASSWORD', getenv( 'WORDPRESS_DB_PASSWORD' ) ?: '' );
	define( 'DB_HOST', $db_host );
} else {
	define( 'DB_NAME', 'unfold_sqlite' );
	define( 'DB_USER', '' );
	define( 'DB_PASSWORD', '' );
	define( 'DB_HOST', '' );
	define( 'DB_ENGINE', 'sqlite' );
	define( 'DB_DIR', rtrim( $unfold_data_dir, '/' ) . '/database/' );
	define( 'DB_FILE', '.ht.sqlite' );
}

define( 'DB_CHARSET', 'utf8mb4' );
define( 'DB_COLLATE', '' );

// Authentication keys & salts (provide stable UNFOLD_WP_SALT_SEED via Cloud Run env/secret).
$salt_seed = getenv( 'UNFOLD_WP_SALT_SEED' ) ?: 'unfold-cloudrun-default-seed-change-me';
foreach ( array( 'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT' ) as $k ) {
	if ( ! defined( $k ) ) {
		define( $k, hash( 'sha256', $salt_seed . '|' . $k ) );
	}
}

$table_prefix = getenv( 'WORDPRESS_TABLE_PREFIX' ) ?: 'wp_';

// Dynamic URL so *.run.app and custom domains work seamlessly without hardcoding.
$explicit_url = rtrim( (string) ( getenv( 'UNFOLD_SITE_URL' ) ?: '' ), '/' );
if ( '' !== $explicit_url ) {
	define( 'WP_HOME', $explicit_url );
	define( 'WP_SITEURL', $explicit_url );
} elseif ( ! empty( $_SERVER['HTTP_HOST'] ) ) {
	$scheme = ( ! empty( $_SERVER['HTTPS'] ) && 'off' !== $_SERVER['HTTPS'] ) ? 'https' : 'http';
	$host   = preg_replace( '/[^a-zA-Z0-9.\-:]/', '', (string) $_SERVER['HTTP_HOST'] );
	if ( '' !== $host ) {
		define( 'WP_HOME', $scheme . '://' . $host );
		define( 'WP_SITEURL', $scheme . '://' . $host );
	}
}

// Built-in AI extractor worker (auto-launched when a project ZIP is queued).
if ( ! defined( 'UNFOLD_EXTRACT_PYTHON' ) && is_file( '/opt/unfold-extractor-venv/bin/python3' ) ) {
	define( 'UNFOLD_EXTRACT_PYTHON', '/opt/unfold-extractor-venv/bin/python3' );
}
if ( ! defined( 'UNFOLD_EXTRACT_WORKER' ) && is_file( '/opt/unfold-extractor/unfold_worker.py' ) ) {
	define( 'UNFOLD_EXTRACT_WORKER', '/opt/unfold-extractor/unfold_worker.py' );
}

// Optional SMTP overrides via Cloud Run env vars / Secret Manager.
foreach ( array( 'UNFOLD_SMTP_HOST', 'UNFOLD_SMTP_PORT', 'UNFOLD_SMTP_USER', 'UNFOLD_SMTP_PASS', 'UNFOLD_SMTP_FROM', 'UNFOLD_SMTP_SECURE' ) as $smtp_const ) {
	$val = getenv( $smtp_const );
	if ( false !== $val && '' !== $val ) {
		define( $smtp_const, 'UNFOLD_SMTP_PORT' === $smtp_const ? (int) $val : $val );
	}
}

define( 'WP_DEBUG', '1' === (string) getenv( 'WP_DEBUG' ) );
define( 'DISALLOW_FILE_EDIT', true );

if ( ! defined( 'ABSPATH' ) ) {
	define( 'ABSPATH', __DIR__ . '/' );
}

require_once ABSPATH . 'wp-settings.php';
