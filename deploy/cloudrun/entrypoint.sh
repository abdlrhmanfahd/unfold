#!/usr/bin/env bash
set -euo pipefail

PORT="${PORT:-8080}"
DATA_DIR="${UNFOLD_DATA_DIR:-/mnt/unfold-data}"
WP_ROOT="/var/www/html"

# 1. Configure Apache to listen on Cloud Run's $PORT.
sed -ri "s/^Listen [0-9]+/Listen ${PORT}/" /etc/apache2/ports.conf
sed -ri "s/:[0-9]+>/:${PORT}>/" /etc/apache2/sites-available/000-default.conf

# 2. Prepare persistent storage directory (GCS FUSE volume or local fallback).
if ! mkdir -p "${DATA_DIR}/database" "${DATA_DIR}/uploads" "${DATA_DIR}/unfold-private" 2>/dev/null; then
    echo "[unfold] Warning: ${DATA_DIR} is not writable; falling back to /var/unfold-data" >&2
    DATA_DIR="/var/unfold-data"
    export UNFOLD_DATA_DIR="${DATA_DIR}"
    mkdir -p "${DATA_DIR}/database" "${DATA_DIR}/uploads" "${DATA_DIR}/unfold-private"
fi
chown -R www-data:www-data "${DATA_DIR}" 2>/dev/null || true

# 3. Copy fresh WordPress core if /var/www/html is empty (standard wordpress image pattern).
if [ ! -e "${WP_ROOT}/wp-includes/version.php" ]; then
    cp -a /usr/src/wordpress/. "${WP_ROOT}/"
fi

# 4. Sync the latest Unfold plugin, theme, and wp-config.php from the built image.
rm -rf "${WP_ROOT}/wp-content/plugins/unfold" "${WP_ROOT}/wp-content/themes/unfold-theme"
mkdir -p "${WP_ROOT}/wp-content/plugins" "${WP_ROOT}/wp-content/themes"
cp -a /usr/src/unfold-content/plugins/unfold "${WP_ROOT}/wp-content/plugins/unfold"
cp -a /usr/src/unfold-content/themes/unfold-theme "${WP_ROOT}/wp-content/themes/unfold-theme"
cp -a /usr/src/unfold-content/wp-config.php "${WP_ROOT}/wp-config.php"

# 5. Symlink persistent uploads and unfold-private to the mounted data volume.
rm -rf "${WP_ROOT}/wp-content/uploads" "${WP_ROOT}/wp-content/unfold-private"
ln -s "${DATA_DIR}/uploads" "${WP_ROOT}/wp-content/uploads"
ln -s "${DATA_DIR}/unfold-private" "${WP_ROOT}/wp-content/unfold-private"

# 6. Enable official WordPress SQLite drop-in when no external MySQL host is configured.
if [ -z "${WORDPRESS_DB_HOST:-}" ]; then
    rm -rf "${WP_ROOT}/wp-content/plugins/sqlite-database-integration"
    cp -a /usr/src/unfold-sqlite/sqlite-database-integration "${WP_ROOT}/wp-content/plugins/sqlite-database-integration"
    sed "s|{SQLITE_IMPLEMENTATION_FOLDER_PATH}|${WP_ROOT}/wp-content/plugins/sqlite-database-integration|g; s|{SQLITE_PLUGIN}|sqlite-database-integration/load.php|g" \
        "${WP_ROOT}/wp-content/plugins/sqlite-database-integration/db.copy" \
        > "${WP_ROOT}/wp-content/db.php"
else
    rm -f "${WP_ROOT}/wp-content/db.php"
fi

chown -R www-data:www-data "${WP_ROOT}/wp-content" 2>/dev/null || true

# 7. Zero-touch first-boot WordPress install + highest-authority dummy admin account.
SITE_URL="${UNFOLD_SITE_URL:-http://localhost:${PORT}}"
SITE_TITLE="${UNFOLD_SITE_TITLE:-Unfold}"
ADMIN_USER="${UNFOLD_DUMMY_USER:-unfold.admin}"
ADMIN_EMAIL="${UNFOLD_DUMMY_EMAIL:-dummy.admin@kau.edu.sa}"
ADMIN_PASS="${UNFOLD_DUMMY_PASS:-UnfoldAdmin#2026!}"

if ! wp --allow-root --path="${WP_ROOT}" core is-installed >/dev/null 2>&1; then
    echo "[unfold] First boot detected: installing WordPress and provisioning admin account (${ADMIN_USER})..."
    wp --allow-root --path="${WP_ROOT}" core install \
        --url="${SITE_URL}" \
        --title="${SITE_TITLE}" \
        --admin_user="${ADMIN_USER}" \
        --admin_password="${ADMIN_PASS}" \
        --admin_email="${ADMIN_EMAIL}" \
        --skip-email
    wp --allow-root --path="${WP_ROOT}" theme activate unfold-theme
    wp --allow-root --path="${WP_ROOT}" plugin activate unfold
    wp --allow-root --path="${WP_ROOT}" rewrite structure '/%postname%/' --hard
    wp --allow-root --path="${WP_ROOT}" eval 'Unfold_Accounts::maybe_install_roles(); Unfold_Portals::ensure_pages();'
    ADMIN_ID="$(wp --allow-root --path="${WP_ROOT}" user get "${ADMIN_USER}" --field=ID)"
    wp --allow-root --path="${WP_ROOT}" user meta update "${ADMIN_ID}" unfold_email_verified 1
    chown -R www-data:www-data "${DATA_DIR}" 2>/dev/null || true
    echo "[unfold] Bootstrap complete."
fi

wp --allow-root --path="${WP_ROOT}" core update-db --quiet 2>/dev/null || true

# 8. Ensure a persistent worker token exists and export it for the built-in AI extractor.
TOKEN_FILE="${DATA_DIR}/worker-token.txt"
HAS_HASH="$(wp --allow-root --path="${WP_ROOT}" option get unfold_worker_token_hash 2>/dev/null || true)"
if [ ! -s "${TOKEN_FILE}" ] || [ -z "${HAS_HASH}" ]; then
    wp --allow-root --path="${WP_ROOT}" eval 'echo Unfold_Settings::rotate_worker_token();' > "${TOKEN_FILE}"
    chmod 600 "${TOKEN_FILE}" 2>/dev/null || true
    chown www-data:www-data "${TOKEN_FILE}" 2>/dev/null || true
fi
export UNFOLD_WORKER_TOKEN="$(tr -d '\r\n' < "${TOKEN_FILE}")"

exec apache2-foreground
