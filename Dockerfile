# syntax=docker/dockerfile:1

# ---- build: install everything, generate the Prisma client, compile TypeScript
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json ./
# `prisma generate` only reads the schema; the URL is a placeholder, never used.
RUN DATABASE_URL="postgresql://build:build@localhost:5432/build" npx prisma generate

COPY src ./src
RUN npm run build

# ---- runtime: production dependencies + the prisma CLI for migrations
FROM node:22-alpine AS runtime
# Links the ghcr.io package to this repo so GITHUB_TOKEN can push to it.
LABEL org.opencontainers.image.source="https://github.com/opuopu/samiabonhart_backend"
ENV NODE_ENV=production \
    PORT=5000
WORKDIR /app

COPY package.json package-lock.json ./
# prisma (migrations) is a dev dependency; add the exact locked version on top.
RUN npm ci --omit=dev \
 && npm install --no-save \
      "prisma@$(node -p "require('./package-lock.json').packages['node_modules/prisma'].version")" \
 && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY --from=build /app/generated ./generated
# Fonts drawn into contract PDFs.
COPY assets ./assets
COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json ./
COPY docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh

USER node
EXPOSE 5000

ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "dist/src/server.js"]
