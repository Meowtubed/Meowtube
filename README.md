# MeowTube

## Run locally

Needs [Bun](https://bun.sh) 1.4 or newer, `ffmpeg`, and network access to YouTube.

```sh
bun run start
```

The site is at <http://127.0.0.1:3000> and Studio at <http://127.0.0.1:3001>. Create an account at `/join`, then make it an admin with `bun run admin <username>`.

## Run with Docker

Needs Docker with Compose.

```sh
cp .env.example .env      # set POSTGRES_PASSWORD
docker compose up -d --build
docker compose exec meowtube-web bun run admin <username>   # after joining
```

This starts PostgreSQL, a media service, the site on port 3000 and Studio on port 3001. `docker compose down` keeps your data; `down -v` deletes it.

Only the machine itself can reach it until you set `BIND=0.0.0.0` in `.env`. Turn on HTTPS before doing that, or keep it on a private network.

## HTTPS

Needs a domain name. Point `yourdomain.example` and `studio.yourdomain.example` at the machine, open ports 80 and 443, and set in `.env`:

```sh
COMPOSE_FILE=docker-compose.yml:docker-compose.https.yml
DOMAIN=yourdomain.example
BIND=0.0.0.0
```

Then run `docker compose up -d --build`. Caddy gets and renews the certificates.

For a private name such as `meowtube.home.arpa`, Caddy signs the certificate itself. Copy it out with `docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .` and trust it on each device.

## Configuration

| Variable | Meaning | Default |
|---|---|---|
| `HOST` | Listener address | `127.0.0.1` |
| `PORT` | Site port | `3000` |
| `STUDIO_PORT` | Studio port | `3001` |
| `SITE_DOMAIN` | Serve Studio at `studio.` of this name, behind an HTTPS proxy | unset |
| `DATABASE_PATH` | SQLite file | `data/meowtube.sqlite` |
| `DATABASE_URL` | Use PostgreSQL instead of SQLite (needs `libpq`) | unset |
| `MEDIA_DIR` | Uploaded videos and pictures | `media` |
| `BACKUP_DIR` | Database backups made from the admin panel | `backups` next to the database |
| `SERVICE` | `web`, `studio`, `media` or `all` | `all` |
| `MEDIA_URL` | Where web and Studio send media requests | unset |
| `MEDIA_PORT` | Media service port | `3002` |
