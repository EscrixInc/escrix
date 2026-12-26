FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts || npm install --omit=dev
COPY tsconfig.json ./
COPY src ./src
RUN npm install --no-save typescript@^5.7.0 @types/node@^22 @types/express@^4.17.21 && npx tsc -p tsconfig.json && npm prune --omit=dev
EXPOSE 8787
CMD ["node", "dist/server.js"]
