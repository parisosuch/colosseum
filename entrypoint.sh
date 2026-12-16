#!/bin/sh
# Migrate, then serve. drizzle-kit migrate is idempotent (applied migrations
# are tracked in drizzle.__drizzle_migrations and skipped), so every boot runs
# it and the server only accepts traffic once the schema is current. A failed
# migration exits non-zero and the container stops instead of serving against
# a half-migrated database.
set -e

echo "Applying database migrations..."
bun run db:migrate:drizzle

# One-shot data fixes (scripts/data/), tracked in the data_migration ledger the
# same way drizzle tracks schema migrations. Each runs once and is skipped
# thereafter, so a settled deployment costs a single SELECT. Runs after the
# schema migrations so a data fix can rely on its column existing. A migration
# marked `required` exits non-zero here and stops the container; the rest log
# and let the boot continue.
echo "Applying data migrations..."
bun run data:migrate

# Preview deployments only: SEED_ON_BOOT=true loads the dev fixtures (alice and
# bob, password "password") so a reviewer can sign in. Production and
# self-hosted installs leave it unset and never reach the seed. The script
# refuses, logging a line and letting the boot continue, when the database holds
# any user who isn't a seed fixture. A failure inside the seed exits non-zero
# and stops the container, so a broken preview shows as broken, not empty.
if [ "$SEED_ON_BOOT" = "true" ]; then
  echo "Seeding preview fixtures (SEED_ON_BOOT=true)..."
  bun --conditions=react-server scripts/seed-preview.ts
fi

echo "Starting server..."
exec bun run start
