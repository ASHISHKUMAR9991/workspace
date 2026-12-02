FROM node:22-bookworm-slim AS client-build

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY client/package.json client/package-lock.json ./client/
RUN npm ci --prefix client
COPY client ./client
RUN npm --prefix client run build

FROM node:22-bookworm-slim AS server-runtime

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4000
ENV DATA_DIR=/app/server/data

COPY server/package.json server/package-lock.json ./server/
RUN npm ci --prefix server --omit=dev
COPY server ./server
COPY --from=client-build /app/client/dist ./client/dist

EXPOSE 4000
VOLUME ["/app/server/data"]
CMD ["node", "server/index.js"]
