#!/bin/sh
set -e

DATA_DIR="${SUB_STORE_DATA_BASE_PATH:-/opt/app/data}"

if [ "$(id -u)" = "0" ]; then
    mkdir -p "$DATA_DIR"
    chown -R node:node "$DATA_DIR"
    exec su-exec node "$@"
fi

exec "$@"
