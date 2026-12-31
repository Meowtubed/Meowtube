# One image for the web, Studio and media services; SERVICE picks which one a container is.
FROM oven/bun:1-debian
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libpq5 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY data/studio ./data/studio
RUN mkdir -p media && chown -R bun:bun media data
USER bun
ENV HOST=0.0.0.0
CMD ["bun", "src/server.ts"]
