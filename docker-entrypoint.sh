#!/bin/sh
set -e

SECRET_FILE=/app/config/.session_secret
mkdir -p /app/config /data

if [ -z "${SECRET_KEY:-}" ]; then
  if [ ! -s "$SECRET_FILE" ]; then
    node -e 'process.stdout.write(require("crypto").randomBytes(48).toString("base64"))' > "$SECRET_FILE"
    chmod 600 "$SECRET_FILE" 2>/dev/null || true
  fi
  SECRET_KEY="$(cat "$SECRET_FILE")"
  export SECRET_KEY
fi

# Fix permissions on mounted volumes, then drop to nextjs user.
# The config folder is small: fix it before starting. /data can be a whole multi-terabyte library, so
# walking it happens in the background at low priority and the app answers straight away instead of
# minutes later. It only touches what isn't already owned.
find /app/config ! -user nextjs -exec chown nextjs:nodejs {} + 2>/dev/null || true
chown nextjs:nodejs /data 2>/dev/null || true
(nice -n 19 find /data -mindepth 1 ! -user nextjs -exec chown nextjs:nodejs {} + 2>/dev/null || true) &
exec su-exec nextjs node /app/server.js
