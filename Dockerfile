# SidelineReel backend — Fastify REST + MCP (Cloud Run service)
# Long-running entry is server.js (HOST defaults 0.0.0.0, PORT from env).
# Vercel deployment (api/index.js) is unaffected by this file.
FROM node:20-slim

WORKDIR /app
ENV NODE_ENV=production

# Install production dependencies first (layer-cached on lockfile changes).
# ffmpeg-static ships its binary inside node_modules — included by npm ci.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# Cloud Run injects PORT; server.js defaults to 8787 locally and binds
# 0.0.0.0 unless HOST overrides it.
EXPOSE 8080
CMD ["node", "server.js"]
