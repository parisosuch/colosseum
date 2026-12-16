# Colosseum

Colosseum is a self-hostable, [Are.na](https://www.are.na/)-style tool for
collecting and organizing the web. You save **blocks** — links, images, text,
PDFs, videos, YouTube/Spotify embeds — into **channels**, laid out as columns,
and browse everyone's public channels from an explore feed. It's built with
Next.js (App Router), Postgres via Drizzle, and Better Auth, and ships as a
single Docker Compose stack.

- **Self-host it** with [Docker Compose](#self-hosting-docker-compose).
- **Hack on it** — see [Local development](#local-development) and
  [CONTRIBUTING.md](./CONTRIBUTING.md).
- **License:** [MIT](./LICENSE).

## Docs

- [REST API](docs/api.md) — CRUD your channels and blocks programmatically.
- [MCP server](docs/mcp.md) — connect Claude Desktop, Claude Code, or any
  other MCP client to manage your channels and blocks.

## Self-hosting (Docker Compose)

The whole app ships as one [`compose.yaml`](./compose.yaml): an `app` service
(Next.js), a `db` service (Postgres 17), and a `storage` volume for uploaded
file bytes. Migrations run on boot — the entrypoint applies pending Drizzle
migrations (idempotently) before the server accepts traffic, so there is never
a manual migration step.

### First run

```bash
echo "AUTH_SECRET=$(openssl rand -base64 32)" > .env
docker compose up -d --build
```

Then open http://localhost:3000 and sign up — the first account needs no
invite code.

Optionally set `POSTGRES_PASSWORD` in the same `.env` (defaults to `postgres`;
the database is only reachable from the compose network either way).

Deploying behind a real domain (Coolify, a reverse proxy, etc.)? Set
`BETTER_AUTH_URL` in the same `.env` to that public URL — otherwise
sign-in/sign-up requests fail with a 403 `Invalid origin`.

Channel canvases sync live over a WebSocket on the same port, under
`/realtime/`, so the proxy has to pass WebSocket upgrades through. Caddy,
Traefik and Coolify do this by default. nginx needs `proxy_http_version 1.1`
plus the `Upgrade` and `Connection` headers set for that location.

### Upgrading

```bash
git pull
docker compose up -d --build
```

That's the whole procedure — the image builds from source. The new build
migrates on boot, before serving, in two passes:

1. **Schema** — `drizzle-kit migrate`, tracked in `__drizzle_migrations`. A
   failure exits non-zero and the container stops rather than serving against a
   half-migrated database.
2. **Data** — the one-shot fixes in `scripts/data/`, tracked in the
   `data_migration` table. These are the backfills and byte-moves a schema
   change leaves behind: warming image thumbnails, decoding video posters,
   copying blobs into a newly configured bucket.

Both are idempotent and both skip what they've already done, so a settled
deployment costs a single query and boots straight through. **There is no
upgrade checklist to follow** — that's the point of the ledger. Skipping
releases is fine; anything you missed runs on the next boot, in order.

A data migration that only affects performance (every one today) logs its
failure and lets the boot continue, so a transient storage outage can't keep
the app from serving. It leaves no ledger row, so the next boot retries it.
One that reports it still has work — the video posters, when ffmpeg isn't
installed yet — is likewise retried, so installing ffmpeg later is enough to
get the posters without running anything by hand. To run the set outside a
container boot: `bun run data:migrate`.

File bytes never migrate — blobs are immutable and content-addressed, so the
storage volume carries across any upgrade untouched.

### Backup and restore

Back up the database and the storage volume:

```bash
docker compose exec db pg_dump -Fc -U postgres postgres > colosseum.dump
docker run --rm -v colosseum_storage:/data -v "$PWD":/backup alpine \
  tar czf /backup/storage.tar.gz -C /data .
```

Restore into a fresh stack:

```bash
docker compose up -d db
docker compose exec -T db pg_restore -U postgres -d postgres --clean --if-exists < colosseum.dump
docker run --rm -v colosseum_storage:/data -v "$PWD":/backup alpine \
  tar xzf /backup/storage.tar.gz -C /data
docker compose up -d
```

### S3 / CDN storage (optional)

By default blobs live on the local `storage` volume. To serve them from
S3-compatible storage (AWS S3, Cloudflare R2, MinIO) — for stateless or
multi-instance deploys, or CDN-backed delivery — set `S3_BUCKET` (and the
other `S3_*` vars from `.env.example`) in the compose `.env`. Its presence
switches every blob operation to the bucket; unset, nothing changes.

With S3 configured the app stays off the byte path: public media redirects to
`CDN_URL` (or the bucket) and private media redirects to a short-lived signed
URL minted only after the request is authorized — so private content is served
straight from the store's edge without a public bucket.

Switching an existing deployment is safe: on the next boot the container copies
any disk-resident blobs into the bucket before serving, so nothing is orphaned.
That's one of the data migrations described under
[Upgrading](#upgrading) — it runs itself, records that it finished, and every
later boot skips it, so once it's done you can drop the local storage volume.

To move **back** to local disk, run `bun run export-blobs` **while S3 is still
configured** (it reads through the bucket and writes to `STORAGE_DIR`), then
unset `S3_BUCKET` and redeploy. It's a deliberate one-off, not boot automation,
because it needs both stores reachable at once.

### Redis cache

The stack includes a `redis` service that caches the hottest, stable queries —
channel metadata and the per-user channel lists. It's **on by default**: the
`app` points at `redis://redis:6379` out of the box, so `docker compose up`
gives you caching with no extra steps.

The cache is **best-effort**: if Redis is unreachable the app falls back to
Postgres on every query and reconnects on its own, so a Redis outage degrades
performance but never takes the app down. Writes (creating, editing, or deleting
a channel) invalidate the affected entries immediately, and a short TTL (5
minutes for channel metadata, 30 for the channel lists) backstops anything
missed.

To turn caching **off**, set `REDIS_CACHE_ENABLED=false` in the compose `.env`
(you can also remove the `redis` service). To use an **external** Redis instead
of the bundled one, override `REDIS_URL` in `.env`.

### Preview deployments (`SEED_ON_BOOT`)

> [!WARNING]
> Only set `SEED_ON_BOOT` on a throwaway preview instance. The seed creates
> `alice@example.test` and `bob@example.test` with the password `password`
> (alice is an admin), plus 60 filler accounts. Leave it unset on any instance
> that holds real data.

With `SEED_ON_BOOT=true`, the container loads the dev fixtures (`scripts/seed.ts`)
on every boot, after the migrations. The seed replaces its own rows each time,
so restarts land on the same state. If the database holds any user who isn't a
seed fixture, the boot logs a line and skips the seed. A failure inside the seed
stops the container.

[`compose.coolify.yaml`](./compose.coolify.yaml) is the same stack without the
host port bindings, for Coolify, which runs each PR preview as its own copy of
the stack and routes to it through its proxy. `compose.yaml` stays the file to
self-host with.

## Local development

Auth runs in-process (Better Auth) and the schema is owned by Drizzle
migrations in [`drizzle/`](./drizzle). The local dev database is the same
`db` service from [`compose.yaml`](./compose.yaml) that production uses,
mapped to `127.0.0.1:54322`.

### Prerequisites

- [Docker](https://docs.docker.com/get-docker/) running (on WSL: `sudo service docker start`)
- [Bun](https://bun.sh)

### First-time setup

```bash
bun install
cp .env.example .env.local      # safe local defaults

bun run db:start                # boots the local Postgres (Docker)
bun run db:migrate:drizzle      # creates the schema
bun run db:seed                 # loads sample data (optional)
bun run dev                     # http://localhost:3000
```

Postgres is reachable at `postgresql://postgres:postgres@127.0.0.1:54322/postgres`.

`bun run db:seed` populates deterministic sample data (users, channels, blocks,
invites) so you have something to browse — e.g. the `/alice` and `/bob`
profiles. It does not create login credentials: to sign in, sign up in the app.
The first account needs no invite code; every account after that does (mint
codes on `/invites`).

### Everyday commands

```bash
bun run db:start                # start the Postgres container
bun run db:stop                 # stop it (data persists)
bun run db:reset                # wipe the DB (run db:migrate:drizzle after)
bun run db:generate             # generate a migration from lib/db/schema.ts
bun run db:migrate:drizzle      # apply pending Drizzle migrations
bun run db:seed                 # load deterministic sample data / test fixtures
bun run test                    # run the test suite (needs a running, seeded DB)
```

`make db-reset` chains the wipe + migrate + seed for you. The `db:*` scripts
drive the compose `db` service (with `.env.local` as the compose env file, so
the required variables are always present).

### Testing

Tests use Bun's built-in runner (`bun test`) against a real Postgres, so start
and seed the DB first:

```bash
make db-reset                   # wipe, migrate, seed
make test                       # or: bun run test
```

The data-access layer imports `server-only`, so `db:seed` and `test` run with
`--conditions=react-server`. CI runs the same suite against a throwaway
Postgres service on every PR.

### Changing the schema

Edit [`lib/db/schema.ts`](./lib/db/schema.ts), run
`bun run db:generate --name <name>` to emit SQL into `drizzle/`, then
`bun run db:migrate:drizzle` to apply it.

### Troubleshooting (WSL / Docker)

- **`permission denied while trying to connect to the Docker daemon socket`** —
  your user isn't in the `docker` group. Add it once, then start a new session:
  ```bash
  sudo usermod -aG docker $USER
  newgrp docker            # applies to the current shell; or restart the shell
  ```
  On WSL, the cleanest way to make the group stick everywhere is to run
  `wsl --shutdown` from Windows PowerShell and reopen the terminal. Verify with
  `docker ps` (no `sudo`, no error).
- **`Docker Desktop is a prerequisite...` / daemon not reachable** — the daemon
  isn't running. If you use a native Docker Engine inside WSL (no Docker
  Desktop integration), start it with `sudo service docker start`. It does not
  auto-start on boot unless you enable systemd in `/etc/wsl.conf`:
  ```ini
  [boot]
  systemd=true
  ```
  (then `wsl --shutdown` and reopen). With systemd on, `docker.service` starts
  automatically.

### Screenshots (puppeteer / Chromium)

URL blocks render screenshots captured at runtime by
`captureWebsiteScreenshot` (`lib/colosseum/screenshot.ts`), which drives
**puppeteer + Chromium**. Chromium needs system libraries that aren't installed
by default on minimal Linux / WSL. If you see:

```
error while loading shared libraries: libnspr4.so: cannot open shared object file
```

install the Chromium runtime libraries (the screenshot route at
`app/api/screenshot/route.ts` needs these too — including in the production
Docker image):

```bash
# Ubuntu 24.04 "noble" (uses the t64 package variants)
sudo apt-get update && sudo apt-get install -y \
  libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 \
  libdrm2 libgbm1 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
  libxrandr2 libpango-1.0-0 libcairo2 libasound2t64 libxshmfence1 \
  fonts-liberation libgtk-3-0
```

On Ubuntu 22.04 and earlier, use `libasound2` instead of `libasound2t64`.

### Video posters (ffmpeg)

A video block's card shows a poster frame decoded at upload time, so a channel
full of videos loads a row of small images rather than fetching part of every
file. The decoding is done by **ffmpeg**, which the Docker image installs. If
you run outside the image, put it on `PATH` (or point `FFMPEG_PATH` at a build):

```bash
sudo apt-get install -y ffmpeg
```

It's optional. Without it, uploads and playback work exactly as before — the
cards just show a placeholder with a play badge instead of a frame.

Already have video blocks? Their posters are decoded by a data migration on the
next boot after ffmpeg is available (see [Upgrading](#upgrading)) — nothing to
run by hand. Anything it skips is retried lazily the first time a card asks for
that poster.

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) for
the development setup, branching model, and PR checklist, and note the
[Code of Conduct](./CODE_OF_CONDUCT.md). Found a security issue? See
[SECURITY.md](./SECURITY.md).

## License

Colosseum is released under the [MIT License](./LICENSE).
