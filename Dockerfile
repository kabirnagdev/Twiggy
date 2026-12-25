FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --maxsockets=6 --fetch-timeout=45000 --fetch-retry-mintimeout=2000 --loglevel=http
COPY src ./src
COPY schema.sql ./
COPY migrations ./migrations
COPY 1797832421911-twiggy_genie_v1/twiggy_genie_v1/*.json ./1797832421911-twiggy_genie_v1/twiggy_genie_v1/
USER node
EXPOSE 3000
CMD ["node","src/main.ts"]
