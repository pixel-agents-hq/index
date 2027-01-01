# Build the SPA, then serve the static output. For self-hosting only (#17) —
# the official index deploys this same workspace to GitHub Pages instead
# (.github/workflows/pages.yml); this image exists so `docker compose up`
# alone is a complete, working self-hosted index with no external CDN.
#
# Build context is the REPO ROOT, not this directory:
#   docker build -f apps/web/Dockerfile -t pixel-index-web .
#
# One image serves any deployment: the API's address is set when the container
# starts. It runs as a non-root user and writes only to /tmp, so it also works
# with a read-only root filesystem and every capability dropped:
#   docker run -p 8080:8080 -e API_BASE_URL=https://api.example.com \
#     --read-only --tmpfs /tmp --cap-drop ALL pixel-index-web

FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
# Every workspace's tsconfig extends this, so `tsc` cannot run without it.
# Beside the manifests rather than with the source below: it changes about as
# often as they do, and the layer caching should reflect that.
COPY tsconfig.strict.json ./
COPY packages/layout-core/package.json ./packages/layout-core/
COPY packages/pixatar/package.json ./packages/pixatar/
COPY apps/web/package.json ./apps/web/
RUN npm ci --workspace @pixel-index/layout-core --workspace @pixel-index/pixatar --workspace @pixel-index/web --include-workspace-root

# The web build's own build/liveOfficeAssets.ts imports @pixel-index/layout-core
# (furnitureCategories()) — like every other workspace that depends on it, this
# has to be built first, since `import` resolves package.json's "main"
# (dist/index.js), not source.
COPY packages/layout-core ./packages/layout-core
RUN npm run build --workspace @pixel-index/layout-core

COPY apps/web ./apps/web

# The live layout-detail preview compiles a small browser-only wrapper around
# the pinned upstream renderer. Copy only what that build consumes; in
# particular, do not copy vendor/node_modules from a developer's checkout.
COPY vendor/pixel-agents.commit ./vendor/pixel-agents.commit
# The header links the pinned upstream; its URL is declared only here.
COPY .gitmodules ./.gitmodules
COPY vendor/pixel-agents/package.json ./vendor/pixel-agents/package.json
COPY vendor/pixel-agents/core ./vendor/pixel-agents/core
COPY vendor/pixel-agents/webview-ui/src ./vendor/pixel-agents/webview-ui/src
COPY vendor/pixel-agents/webview-ui/public ./vendor/pixel-agents/webview-ui/public

# The character designer's seeds draw with the avatar package, which bakes the
# pinned wardrobe (webview-ui/src/characters/art, copied above) into its dist.
# It reads the pin from vendor/pixel-agents.commit, not git: there is no git
# in this image.
COPY packages/pixatar ./packages/pixatar
RUN npm run build --workspace @pixel-index/pixatar

# RUNTIME_CONFIG makes the pages load the /config.js that runtime-config.sh
# writes from API_BASE_URL at startup. VITE_API_BASE_URL is optional: the
# fallback for a container started without API_BASE_URL. VITE_BASE_PATH is
# deliberately NOT set here: this image serves from the domain root, unlike
# the GitHub Pages project-site deploy.
ARG VITE_API_BASE_URL
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}
ENV RUNTIME_CONFIG=true
RUN npm run build --workspace @pixel-index/web

# The official image's non-root variant: its nginx.conf keeps the pid file and
# every temp directory in /tmp.
FROM nginxinc/nginx-unprivileged:alpine AS runtime

COPY --from=builder /app/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --chmod=755 apps/web/runtime-config.sh /docker-entrypoint.d/40-runtime-config.sh

# The base image's own user, repeated because Kubernetes' runAsNonRoot only
# accepts a numeric one.
USER 101

EXPOSE 8080

# 127.0.0.1, not localhost: localhost resolves to ::1 first inside a
# container, and a single-stack listener would fail a check it should pass.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz > /dev/null || exit 1
