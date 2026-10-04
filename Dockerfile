# FB Poster — container image for a hosted deployment (Kooyeb or any Docker host).
#
# What this image is NOT: it is not the desktop app. The installer ships a private
# PostgreSQL next to the app and keeps videos in a folder on the owner's PC; here the
# database comes from DATABASE_URL and the videos have to arrive from somewhere the
# container can reach (Telegram, or an object store) because a folder on a laptop is
# invisible to a data centre.
#
# ffmpeg is installed rather than bundled: frame extraction needs it, and on Windows
# the build fetches and pins a specific binary, whereas here apt's is versioned by the
# base image and a mismatch fails the captions loudly instead of shipping a binary
# nobody verified.
FROM node:20-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg postgresql-client ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies first, so a code change does not reinstall the world.
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund

# Root-level .cjs modules plus the subdirectories they require. A directory that is not
# copied is a MODULE_NOT_FOUND at container start, so this list is asserted in
# test/hosted.test.cjs against the requires in the root modules - add a require, the test
# tells you to add the COPY. license-server/, test*, installer/, docs/ and .env are
# excluded by .dockerignore - the operator backend and the desktop packaging have no
# business in a public image.
COPY *.cjs ./
COPY config ./config
COPY storage ./storage
COPY public ./public
COPY privacy-policy.html terms.html ./

# The app writes uploads, logs, backups, frames and its hash cache. Run as the
# unprivileged node user and give it one directory it owns, mounted as a volume if
# the host has persistent disk (Kooyeb does not - see DEPLOY-kooyeb.md).
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8081 \
    FBPOSTER_DATA_DIR=/data \
    UPLOAD_DIR=/data/uploads \
    LOG_DIR=/data/logs \
    BACKUP_DIR=/data/backups \
    HASH_CACHE_FILE=/data/hash-cache.json
RUN mkdir -p /data/uploads /data/logs /data/backups /data/frames && chown -R node:node /data /app
USER node

EXPOSE 8081
# /health answers without the password, which is what makes it usable as a probe: a
# check that has to authenticate would fail every deploy for the wrong reason.
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8081)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.cjs"]
