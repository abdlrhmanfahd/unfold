FROM wordpress:php8.4-apache

# System packages & PHP extensions required by Unfold (ZipArchive + SQLite + Python AI extractor).
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libzip-dev \
        libsqlite3-dev \
        sqlite3 \
        unzip \
        curl \
        python3 \
        python3-venv \
    && docker-php-ext-install -j"$(nproc)" zip pdo_sqlite \
    && rm -rf /var/lib/apt/lists/*

# Lightweight Python venv for the built-in AI extractor worker (requests + pypdf only).
COPY workers/extractor/requirements.txt /opt/unfold-extractor/requirements.txt
RUN python3 -m venv /opt/unfold-extractor-venv \
    && /opt/unfold-extractor-venv/bin/pip install --no-cache-dir -r /opt/unfold-extractor/requirements.txt
COPY workers/extractor/unfold_worker.py /opt/unfold-extractor/unfold_worker.py

# Install WP-CLI for zero-touch first-boot setup (theme, plugin, dummy admin account).
RUN curl -fsSL https://raw.githubusercontent.com/wp-cli/builds/gh-pages/phar/wp-cli.phar -o /usr/local/bin/wp \
    && chmod +x /usr/local/bin/wp

# Bundle WordPress' official SQLite database integration drop-in (used when no external MySQL is configured).
RUN mkdir -p /usr/src/unfold-sqlite \
    && curl -fsSL https://downloads.wordpress.org/plugin/sqlite-database-integration.latest-stable.zip -o /tmp/sqlite.zip \
    && unzip -q /tmp/sqlite.zip -d /usr/src/unfold-sqlite \
    && rm -f /tmp/sqlite.zip

# PHP limits suited for engineering project uploads & Cloud Run memory.
RUN { \
        echo 'upload_max_filesize = 512M'; \
        echo 'post_max_size = 512M'; \
        echo 'memory_limit = 512M'; \
        echo 'max_execution_time = 300'; \
        echo 'max_input_time = 300'; \
    } > /usr/local/etc/php/conf.d/unfold-uploads.ini

# Apache security rules (block direct access to unfold-private & WP user enumeration).
COPY deploy/cloudrun/apache-unfold.conf /etc/apache2/conf-available/unfold-security.conf
RUN a2enmod rewrite headers && a2enconf unfold-security

# Copy Unfold plugin, block theme, and Cloud Run config/entrypoint.
COPY wp-content/plugins/unfold /usr/src/unfold-content/plugins/unfold
COPY wp-content/themes/unfold-theme /usr/src/unfold-content/themes/unfold-theme
COPY deploy/cloudrun/wp-config-cloudrun.php /usr/src/unfold-content/wp-config.php
COPY deploy/cloudrun/entrypoint.sh /usr/local/bin/unfold-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/unfold-entrypoint.sh \
    && chmod +x /usr/local/bin/unfold-entrypoint.sh

ENV PORT=8080
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/unfold-entrypoint.sh"]
