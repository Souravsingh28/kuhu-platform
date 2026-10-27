# KUHU — one container for cloud hosting (Render, Railway, Fly.io or any Docker host).
# No npm install is needed: the platform has no runtime dependencies (Node's built-in
# HTTP, SQLite, crypto and TypeScript type-stripping are used directly).
FROM node:24-slim

WORKDIR /app

# Production defaults. APP_SECRET must be provided by the host (the server refuses to start without it).
# The database and uploads live on a persistent disk mounted at /data.
ENV NODE_ENV=production \
    APP_MODE=combined \
    ERP_PATH=/erp \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATABASE_FILE=/data/kuhu.db \
    UPLOAD_DIR=/data/uploads \
    TRUST_PROXY=true

COPY package.json ./
COPY src ./src
COPY public ./public
RUN mkdir -p /data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.ts"]
