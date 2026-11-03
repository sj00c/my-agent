FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY runner ./runner
COPY shared ./shared
RUN npx --no-install esbuild runner/index.ts --bundle --platform=node --target=node22 --format=esm --packages=external --outfile=runner.mjs \
    && npm prune --omit=dev --no-audit --no-fund \
    && chmod -R a+rX /app/node_modules /app/runner.mjs

FROM node:22-bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git python3 ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app /workspace /state \
    && chmod 755 /app /workspace /state
ENV NODE_ENV=production \
    HOME=/state \
    CLAUDE_CONFIG_DIR=/state/claude \
    CODEX_HOME=/state/codex
COPY --from=build /app/runner.mjs /app/runner.mjs
COPY --from=build /app/node_modules /app/node_modules
WORKDIR /workspace
# The host supplies its nonroot UID/GID. SDK state is private and writable;
# workspace mutations run only through the host approval bridge.
USER node
ENTRYPOINT ["node", "/app/runner.mjs"]
