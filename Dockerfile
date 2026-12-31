# One image for the web, Studio and media services; SERVICE picks which one a container is.
FROM oven/bun:1-debian
# pg_dump for backups has to be at least as new as the database, so it comes from PostgreSQL's own packages.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libpq5 postgresql-common ca-certificates \
	&& /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
	&& apt-get install -y --no-install-recommends postgresql-client-17 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY data/studio ./data/studio
RUN mkdir -p media data/backups && chown -R bun:bun media data
USER bun
ENV HOST=0.0.0.0
CMD ["bun", "src/server.ts"]
