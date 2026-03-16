# API Dockerfile - Direct run with tsx
FROM node:22-alpine

WORKDIR /app

# Install pnpm
RUN corepack enable && corepack prepare pnpm@10.17.0 --activate

# Copy workspace config
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY apps/api/package.json ./apps/api/

# Install dependencies
RUN pnpm install --frozen-lockfile

# Copy API source and drizzle migrations
COPY apps/api ./apps/api

WORKDIR /app/apps/api

EXPOSE 8787

# Run directly with tsx
CMD ["npx", "tsx", "src/index.ts"]
