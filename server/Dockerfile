FROM node:22-bookworm-slim AS build
WORKDIR /app/server
COPY server/package.json ./package.json
COPY server/package-lock.json ./package-lock.json
RUN npm ci --no-audit --no-fund
COPY server/tsconfig.json ./tsconfig.json
COPY server/src ./src
COPY server/migrations ./migrations
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/server/node_modules ./node_modules
COPY --from=build --chown=node:node /app/server/package.json ./package.json
COPY --from=build --chown=node:node /app/server/dist ./dist
COPY --from=build --chown=node:node /app/server/migrations ./migrations
USER node
EXPOSE 8080
CMD ["node", "dist/api/main.js"]
