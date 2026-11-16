# ---- build stage ----
FROM node:22-slim AS build
WORKDIR /app
# better-sqlite3 ships prebuilt binaries for linux x64/arm64, and this image has no
# compiler, so a dropped prebuild download fails the build outright. npm's default two
# retries are not enough on a builder with a flaky route to the registry.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --fetch-retries 5 --fetch-retry-maxtimeout 120000
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime stage ----
FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# scripts/write-release-note.mjs writes this before `railway up`. The committed
# placeholder keeps the COPY working when that script was not run. Do not ENV
# RAILWAY_GIT_* here — an empty build-arg would hide the runtime values Railway injects.
COPY release-note.json ./release-note.json
ENV RELEASE_NOTE_PATH=/app/release-note.json

# data dir is the mount point for the persistent volume (DB_PATH=data/bets.db).
# Do NOT declare a Docker VOLUME here — Railway manages the mount and rejects it.
# Run as root: Railway mounts the volume owned by root, so a non-root USER cannot
# create the SQLite file inside it (SQLITE_CANTOPEN). This is a single-tenant
# personal container, so running as root here is an acceptable tradeoff.
RUN mkdir -p /app/data

CMD ["node", "dist/index.js"]
