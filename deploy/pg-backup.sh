#!/usr/bin/env bash
set -euo pipefail

# Daily PostgreSQL compressed backup with 7-day retention for DigitalOcean Droplets.
# Usage via cron:
#   0 3 * * * /var/www/social_bot_agent/deploy/pg-backup.sh >> /var/log/lonlone-pg-backup.log 2>&1

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(dirname "$SCRIPT_DIR")"

if [ -f "$APP_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
fi

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set" >&2
  exit 1
fi

BACKUP_DIR="${DATA_DIR:-$APP_DIR/data}/pg-backups"
KEEP_DAYS="${PG_BACKUP_KEEP_DAYS:-7}"
mkdir -p "$BACKUP_DIR"

STAMP="$(date -u +%Y-%m-%d)"
OUT_FILE="$BACKUP_DIR/social_bot_${STAMP}.dump"

pg_dump -Fc "$DATABASE_URL" -f "$OUT_FILE"
find "$BACKUP_DIR" -type f -name 'social_bot_*.dump' -mtime +"$KEEP_DAYS" -delete
echo "[$(date -u +%FT%TZ)] Backup completed: $OUT_FILE"
