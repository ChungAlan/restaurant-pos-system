FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
# 編譯時需要 TypeScript，完成後只保留執行服務所需的相依套件。
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=4000
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY sql/init.sql sql/seed.sql ./sql/
USER node
EXPOSE 4000
# 資料庫初始化成功才開始監聽，exec 讓 Node.js 可以直接接收容器停止訊號。
CMD ["sh", "-c", "node dist/initDb.js --bootstrap && exec node dist/index.js"]
