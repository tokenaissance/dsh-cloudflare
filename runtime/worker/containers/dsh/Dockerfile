# Multi-stage Dockerfile for dsh-cloudflare S2 container.
# - Stage 1 (builder) bundles all 5 S2 providers with esbuild.
# - Stage 2 (runtime) omits esbuild, build sources, and npm cache to maximize
#   ephemeral headroom inside the 2 GB `lite` instance disk.
# - Pre-warms Node 24 portable V8 compile cache during build to cut cold start.
# - Removes hardcoded external DSH_S2_ENDPOINT default.

FROM node:24-bookworm-slim AS builder
RUN npm i -g esbuild@0.28.2
WORKDIR /build
COPY packages/s2-core/src ./packages/s2-core/src
COPY packages/session-persistence-do/src ./packages/session-persistence-do/src
COPY packages/storage-do/src ./packages/storage-do/src
COPY packages/credentials-kv/src ./packages/credentials-kv/src
COPY packages/attachment-r2/src ./packages/attachment-r2/src
COPY packages/spill-r2/src ./packages/spill-r2/src
RUN mkdir -p /out \
 && for pkg in session-persistence-do storage-do credentials-kv attachment-r2 spill-r2; do \
      mkdir -p "/out/@tokenaissance/dsh-${pkg}"; \
      esbuild "packages/${pkg}/src/index.ts" \
        --bundle --platform=node --format=esm --target=node24 \
        --external:@deepseek-ai/* \
        --alias:@tokenaissance/dsh-s2-core=/build/packages/s2-core/src/index.ts \
        --outfile="/out/@tokenaissance/dsh-${pkg}/index.js"; \
      printf '{"name":"@tokenaissance/dsh-%s","type":"module","main":"index.js"}\n' "$pkg" > "/out/@tokenaissance/dsh-${pkg}/package.json"; \
    done

FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep ca-certificates curl iproute2 \
 && rm -rf /var/lib/apt/lists/*
RUN npm i -g @deepseek-ai/dsh@0.4.0-rc.1 \
 && npm cache clean --force \
 && rm -rf /root/.npm
COPY --from=builder /out/@tokenaissance /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@tokenaissance
ENV HOME=/root \
    NODE_COMPILE_CACHE=/opt/node-compile-cache \
    NODE_COMPILE_CACHE_PORTABLE=1
RUN mkdir -p /opt/node-compile-cache \
 && DSH_S2_ENDPOINT=http://127.0.0.1:0 dsh web --dump-config >/dev/null \
 && mkdir -p /root/.dsh/profiles/web/node_modules/@tokenaissance \
 && for pkg in session-persistence-do storage-do credentials-kv attachment-r2 spill-r2; do \
      ln -s "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@tokenaissance/dsh-${pkg}" "/root/.dsh/profiles/web/node_modules/@tokenaissance/dsh-${pkg}"; \
    done
ENV NODE_COMPILE_CACHE_READONLY=1
EXPOSE 8080
COPY worker/containers/dsh/entrypoint.sh /usr/local/bin/dsh-entrypoint.sh
COPY worker/containers/dsh/dsh-restore.sh /usr/local/bin/dsh-restore.sh
COPY worker/containers/dsh/dsh-snapshot.sh /usr/local/bin/dsh-snapshot.sh
COPY worker/containers/dsh/dsh-sync.mjs /usr/local/bin/dsh-sync.mjs
COPY worker/containers/dsh/dsh-token-watch.mjs /usr/local/bin/dsh-token-watch.mjs
COPY worker/containers/dsh/dsh-spill-get /usr/local/bin/dsh-spill-get
COPY worker/containers/dsh/session-patch.yml /usr/local/lib/node_modules/@deepseek-ai/dsh/session-patch.yml
COPY packages/bundle-s2/cordis.patch.yml /usr/local/lib/node_modules/@deepseek-ai/dsh/bundle-s2.patch.yml
RUN chmod +x /usr/local/bin/dsh-entrypoint.sh /usr/local/bin/dsh-restore.sh /usr/local/bin/dsh-snapshot.sh /usr/local/bin/dsh-sync.mjs /usr/local/bin/dsh-token-watch.mjs /usr/local/bin/dsh-spill-get
WORKDIR /workspace
ENTRYPOINT ["sh", "/usr/local/bin/dsh-entrypoint.sh"]
