FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src ./src
COPY site ./site
ENV HOST=0.0.0.0 COOLDOWN_DB=/data/cooldown.db
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.ts"]
