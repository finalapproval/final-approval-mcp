# Standalone stdio MCP server. Built for Glama-style `docker run` indexing
# and for headless/CI agents that want a local MCP process they can talk to
# over stdio with a static API key.

FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=builder /app/dist ./dist

# FINALAPPROVAL_API_KEY must be supplied at `docker run -e` time; leaving it
# unset is intentional — this image is content-addressed and key-agnostic.
ENTRYPOINT ["node", "dist/index.js"]
