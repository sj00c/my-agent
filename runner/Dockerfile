FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# Build tools only: the bundle keeps packages external, so no install scripts (Electron download etc.) are needed.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY runner ./runner
COPY shared ./shared
# The image ships only the packages runner.mjs imports, at their package-lock.json versions (runner/install-runtime.mjs).
RUN npx --no-install esbuild runner/index.ts --bundle --platform=node --target=node22 --format=esm --packages=external --metafile=runner-meta.json --outfile=runner.mjs \
    && mkdir runtime \
    && node runner/install-runtime.mjs runner-meta.json runtime \
    && chmod -R a+rX /app/runtime/node_modules /app/runner.mjs

FROM node:22-bookworm-slim AS runtime
# Contract version with the server; must equal IMAGE_VERSION.runner in server/setup.ts.
LABEL my-bot.image-version="2"
# Debian mirror host serving /debian and /debian-security (e.g. ftp.kr.debian.org) for networks that block
# deb.debian.org; empty keeps the image's default sources.
ARG AGENT_DESK_APT_MIRROR=
RUN if [ -n "$AGENT_DESK_APT_MIRROR" ]; then sed -i "s#deb.debian.org#$AGENT_DESK_APT_MIRROR#g" /etc/apt/sources.list.d/debian.sources; fi \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git python3 ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app /workspace /state \
    && chmod 755 /app /workspace /state
ENV NODE_ENV=production \
    HOME=/state \
    CLAUDE_CONFIG_DIR=/state/claude \
    CODEX_HOME=/state/codex
COPY --from=build /app/runner.mjs /app/runner.mjs
COPY --from=build /app/runtime/node_modules /app/node_modules
WORKDIR /workspace
# The host supplies its nonroot UID/GID. SDK state is private and writable;
# workspace mutations run only through the host approval bridge.
USER node
ENTRYPOINT ["node", "/app/runner.mjs"]
