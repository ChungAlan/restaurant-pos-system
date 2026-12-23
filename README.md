# Restaurant POS & QR Ordering System

整合「顧客 QR Code 點餐、廚房內場 KDS、外場收銀 POS、老闆營運報表」的即時連動餐廳管理系統。

## 技術棧
- **Frontend**: React, TypeScript, Vite, Tailwind CSS, Recharts, Socket.IO Client
- **Backend**: Node.js, Express, TypeScript, Socket.IO
- **Database & Infra**: MySQL 8.0, Docker Compose

## 本地啟動方式
1. 啟動資料庫：`docker compose up -d`
2. 啟動後端：`cd server && cp .env.example .env && npm install && npm run dev`
3. 啟動前端：`cd client && npm install && npm run dev`