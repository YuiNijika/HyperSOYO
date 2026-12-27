FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
COPY --from=build /app /app
RUN mkdir -p /app/.hypersoyo && chown -R node:node /app/.hypersoyo
USER node
EXPOSE 3000
CMD ["node", "examples/basic/dist/server.js"]
