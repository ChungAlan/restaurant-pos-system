import type { RowDataPacket } from 'mysql2';
import { readMenu } from './menu.js';
import http from 'http';
import express, { type ErrorRequestHandler } from 'express';
import { OrderError } from './orders.js';
import { registerRealtime } from './realtime.js';
import { production } from './middleware/auth.js';
import { Server } from 'socket.io';
import { pool } from './db.js';

import { createOrderRouter } from './routes/orderRoutes.js';
import { createPosRouter } from './routes/posRoutes.js';
import { createAuthRouter } from './routes/authRoutes.js';
import { createAdminRouter } from './routes/adminRoutes.js';

const app = express(); // 承接所有 HTTP 路由的 Express 應用。
export const server = http.createServer(app); // 讓 API 與 Socket.IO 使用相同連接埠的伺服器。

/**
 * 核對瀏覽器來源是否符合目前站台。
 * 瀏覽器經同源前端代理存取 API 及 Socket.IO，非瀏覽器客戶端仍可用 Bearer。
 * @param headers 包含來源與目的主機的請求標頭
 */
function validOrigin(headers: http.IncomingHttpHeaders) {
  const { origin, host } = headers; // 請求的瀏覽器來源和實際目的主機。
  return !origin || origin === 'https://' + host || (!production && origin === 'http://' + host);
}

// 與一般 API 共用來源檢查的即時服務。
export const io = new Server(server, {
  allowRequest: /* 從 req 檢查來源後以 done 回覆是否接受握手 */ (req, done) => done(null, validOrigin(req.headers)),
});
registerRealtime(io);

// 從 req 的標頭核對來源，拒絕時用 res 回覆 403，符合條件才呼叫 next。
app.use((req, res, next) => {
  if (!validOrigin(req.headers)) {
    res.status(403).json({ message: '請由本系統的工作台操作' });
    return;
  }
  next();
});
// 後台先驗證身分，再解析含照片的較大請求。
app.use('/api', createAdminRouter(io));
app.use(express.json());

// 用 res 回報 API 和資料庫狀態，資料庫不可用時回覆 503。
app.get('/api/health', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    await pool.query({ sql: 'SELECT id FROM dining_tables LIMIT 1', timeout: 2500 });
    res.json({ status: 'ok', message: 'Restaurant POS API is running' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});

// 用 res 回傳顧客可見的餐點、分類及規格。
app.get('/api/menu', async (_req, res) => {
  res.json(await readMenu());
});

// 依 req.params.key 查照片，以 res 回傳 WebP 或缺檔錯誤。
app.get('/api/menu/photos/:key', async (req, res) => {
  // 依圖片識別碼查出的餐點照片。
  const [photos] = await pool.query<RowDataPacket[]>(
    'SELECT content FROM menu_photos WHERE photo_key = ?', [req.params.key]
  );
  if (!photos[0]) {
    throw new OrderError(404, '找不到照片');
  }
  res.set('Cache-Control', 'public, max-age=86400, immutable')
    .set('X-Content-Type-Options', 'nosniff').type('image/webp').send(photos[0].content);
});

app.use('/api', createOrderRouter(io));
app.use('/api', createPosRouter(io));
app.use('/api', createAuthRouter(io));

/**
 * 將已知業務錯誤及未預期例外轉成 API 回應。
 * @param error 路由拋出的錯誤
 * @param _req 原始 HTTP 請求，保留 Express 介面
 * @param res 用來傳送狀態碼和訊息的回應
 * @param _next 後續錯誤處理函式，保留四參數簽名
 */
const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof OrderError) {
    res.status(error.status).json({ message: error.message });
    return;
  }
  if (error.type === 'entity.too.large') {
    res.status(413).json({ message: '送出資料過大，照片請限制在 5 MB 以內' });
    return;
  }
  if (error.type === 'entity.parse.failed') {
    res.status(400).json({ message: '無效的 JSON 資料' });
    return;
  }
  if (error.code === 'ER_DUP_ENTRY') {
    res.status(409).json({ message: '資料重複，請確認名稱或重新整理' });
    return;
  }
  if (error.code === 'ER_LOCK_DEADLOCK' || error.code === 'ER_LOCK_WAIT_TIMEOUT') {
    res.status(409).json({ message: '其他人正操作這筆資料，請重新確認後再試' });
    return;
  }
  console.error('Request failed:', error);
  res.status(500).json({ message: '系統無法處理請求，請重新核對最新資料' });
};
app.use(handleError);
