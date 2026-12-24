FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production

RUN groupadd --system tomato && useradd --system --gid tomato tomato
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY migrations ./migrations
COPY public ./public
COPY scripts/provision.js ./scripts/provision.js

USER tomato
EXPOSE 3000
CMD ["node", "src/server.js"]
