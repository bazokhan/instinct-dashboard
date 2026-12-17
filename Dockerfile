# The front end is built by Vite before the image is assembled (`npm run build`),
# and the runtime image carries no dependencies at all: one Node process, dist/
# and the agent scripts. Keeping npm out of the image also keeps the build
# reproducible on a host whose builder has no network.
# Pinned, not floating: the runtime carries the Brotli decompression fix, and a
# build that silently picked up an older 22.x would reintroduce the hole. Node 22
# is the same major line the app is tested on, so nothing in the app changes.
FROM node:22.24.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:22.24.0-alpine
WORKDIR /app
ENV NODE_ENV=production
# state lives on a volume so a redeploy does not throw the last payload away
ENV DATA_DIR=/data
COPY package.json server.js ./
COPY agent ./agent
COPY bin ./bin
COPY config ./config
COPY demo ./demo
COPY public ./public
COPY --from=build /app/dist ./dist
# The app only ever writes inside DATA_DIR, so it has no reason to run as root.
# Anything that gets code execution in this container should not land as uid 0
# beside the volume that holds the board's own state.
# curl is here for the container's own health probe: the image shipped none, so a
# curl-based check could only ever fail and the operator learned to ignore it.
RUN apk add --no-cache su-exec curl \
 && apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
 && mkdir -p /data && chown node:node /data
# A volume that already exists was created by an earlier image and is owned by
# root, so `USER node` on its own would make every write to it fail. The entrypoint
# fixes that ownership and then drops to node before anything serves a request.
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
EXPOSE 3000
# The same endpoint the platform probes, answered before the login gate and cheap
# enough to ask every 30 seconds.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1
CMD ["node", "server.js"]
