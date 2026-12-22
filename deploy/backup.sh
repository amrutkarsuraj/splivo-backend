#!/usr/bin/env sh
# Nightly PostgreSQL backup, kept for 14 days. Run from cron on the VPS, e.g.:
#   15 2 * * * /opt/splivo/splivo-backend/deploy/backup.sh >> /var/log/splivo-backup.log 2>&1
# Copy the backup directory off the server too (e.g. to a separate R2 bucket):
# a backup on the same disk does not survive losing the disk.
set -eu
cd "$(dirname "$0")"
DIR="${BACKUP_DIR:-/var/backups/splivo}"
mkdir -p "$DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
docker compose -f docker-compose.yml --env-file .env exec -T db \
  pg_dump -U splivo -d splivo --format=custom --no-owner > "$DIR/splivo-$STAMP.dump"
find "$DIR" -name 'splivo-*.dump' -mtime +14 -delete
echo "backup ok: $DIR/splivo-$STAMP.dump"
