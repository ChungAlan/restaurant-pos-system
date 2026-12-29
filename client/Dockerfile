FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig*.json vite.config.ts index.html ./
COPY src ./src
COPY public ./public
# 同時保留分頁入口清單，讓容器測試能比對瀏覽器實際下載的檔案。
RUN npm run build -- --manifest

# 執行階段由 Nginx 提供靜態資源，並把 API 和即時連線轉送到後端。
FROM nginx:stable-alpine
COPY nginx.conf /etc/nginx/nginx.conf
COPY --from=build /app/dist /usr/share/nginx/html
USER nginx
EXPOSE 8080
ENTRYPOINT ["nginx", "-g", "daemon off;"]
