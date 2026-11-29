# syntax=docker/dockerfile:1
# ZyroCommerce API image. Build: docker build -t zyrocommerce-api .

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci

FROM deps AS build
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN addgroup -S app && adduser -S app -G app
COPY --from=build --chown=app:app /app/package.json ./
COPY --from=build --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/dist ./dist
COPY --from=build --chown=app:app /app/prisma ./prisma
COPY --from=build --chown=app:app /app/prisma.config.ts ./
# Uploaded photos (a volume in docker-compose); owned by app so the server can write them.
RUN mkdir -p /app/uploads && chown app:app /app/uploads
USER app
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD wget -qO- http://127.0.0.1:4000/health > /dev/null || exit 1
# Apply committed migrations, then start. Migrations never run "migrate dev" outside development.
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]
