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

const app = express();
export const server = http.createServer(app);

// 瀏覽器經同源前端代理存取 API 及 Socket.IO，非瀏覽器客戶端仍可用 Bearer。
function validOrigin(headers: http.IncomingHttpHeaders) {
  const { origin, host } = headers;
  return !origin || origin === 'https://' + host || (!production && origin === 'http://' + host);
}

export const io = new Server(server, {
  allowRequest: (req, done) => done(null, validOrigin(req.headers)),
});
registerRealtime(io);

app.use((req, res, next) => {
  if (!validOrigin(req.headers)) {
    res.status(403).json({ message: '請由本系統的工作台操作' });
    return;
  }
  next();
});
app.use(express.json());

app.get('/api/health', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    await pool.query({ sql: 'SELECT id FROM dining_tables LIMIT 1', timeout: 2500 });
    res.json({ status: 'ok', message: 'Restaurant POS API is running' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});

app.get('/api/menu', async (_req, res) => {
  try {
    const [categories] = await pool.query(
      'SELECT id, name, sort_order FROM categories ORDER BY sort_order ASC'
    );
    const [items] = await pool.query(
      'SELECT id, category_id, name, description, price, image_url, stock, is_available FROM menu_items WHERE is_available = 1 ORDER BY id ASC'
    );
    res.json({ categories, items });
  } catch (error) {
    console.error('Failed to fetch menu:', error);
    res.status(500).json({ message: '無法取得菜單資料' });
  }
});

app.use('/api', createOrderRouter(io));
app.use('/api', createPosRouter(io));
app.use('/api', createAuthRouter(io));
app.use('/api', createAdminRouter(io));

const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof OrderError) {
    res.status(error.status).json({ message: error.message });
    return;
  }
  if (error.type === 'entity.parse.failed') {
    res.status(400).json({ message: '無效的 JSON 資料' });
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
