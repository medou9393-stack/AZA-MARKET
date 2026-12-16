#!/bin/sh
# Startup for Railway/Render.
# Persistent storage: when a Railway Volume is attached, Railway injects
# RAILWAY_VOLUME_MOUNT_PATH; DATA_DIR then lives on that volume and survives
# restart/redeploy/spin-down. Without a volume (or explicit DATA_DIR), data
# falls back to ephemeral /tmp and may disappear, so schema/categories and
# the first admin are recreated idempotently on each fresh boot.
set -eu

cd "$(dirname "$0")"

DATA_DIR="${DATA_DIR:-${RAILWAY_VOLUME_MOUNT_PATH:-/tmp/aza-data}}"
export DATA_DIR
mkdir -p "$DATA_DIR" "$DATA_DIR/uploads" "$DATA_DIR/backups"

# Safe default seed: categories only, no demo users/products/sales.
SEED_DEMO=false node seed.js

if [ -n "${ADMIN_NAME:-}" ] && [ -n "${ADMIN_EMAIL:-}" ] && \
   [ -n "${ADMIN_PHONE:-}" ] && [ -n "${ADMIN_PASSWORD:-}" ]; then
  # Idempotency: a restart with the same temporary database (or a manual
  # restart before the filesystem is cleared) must not fail just because
  # the admin already exists.
  if node -e '
    const { db } = require("./database");
    const email = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
    const row = db.prepare("SELECT id FROM users WHERE email = ? AND role = ?").get(email, "admin");
    db.close();
    process.exit(row ? 0 : 1);
  '; then
    echo "Admin already exists; continuing."
  elif node create-admin.js; then
    echo "Admin is ready."
  else
    echo "Admin creation failed. Check ADMIN_NAME, ADMIN_EMAIL, ADMIN_PHONE, and ADMIN_PASSWORD in the hosting variables." >&2
    exit 1
  fi
elif [ -n "${ADMIN_NAME:-}${ADMIN_EMAIL:-}${ADMIN_PHONE:-}${ADMIN_PASSWORD:-}" ]; then
  echo "Admin not created: set all of ADMIN_NAME, ADMIN_EMAIL, ADMIN_PHONE, and ADMIN_PASSWORD in the hosting variables." >&2
else
  echo "Admin not created: ADMIN_* environment variables are not set." >&2
fi

# Render injects PORT; server.js reads it and binds HOST (0.0.0.0 in render.yaml).
exec node server.js
