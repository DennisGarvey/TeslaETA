FROM node:24.24.0-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public
RUN mkdir /data && chown node:node /data && chmod 700 /data
ARG APP_COMMIT
ENV APP_COMMIT=${APP_COMMIT}
ENV NODE_ENV=production PORT=3001 DATABASE_PATH=/data/eta.sqlite
USER node
EXPOSE 3001
CMD ["node", "server/index.js"]
