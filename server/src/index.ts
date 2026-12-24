import http from 'http';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { Server } from 'socket.io';
import { pool } from './db.js';

import { createOrderRouter } from './routes/orderRoutes.js';
import { createPosRouter } from './routes/posRoutes.js';
import { createAuthRouter } from './routes/authRoutes.js';
import { createAdminRouter } from './routes/adminRoutes.js';

dotenv.config();

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: 'http://localhost:5173',
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
  },
});

app.use(cors());
app.use(express.json());

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', message: 'Restaurant POS API is running' });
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
app.use('/api', createAuthRouter());
app.use('/api', createAdminRouter());

io.on('connection', (socket) => {
  console.log(`Client connected: ${socket.id}`);

  socket.on('join_room', (room: string) => {
    socket.join(room);
    console.log(`Socket ${socket.id} joined room: ${room}`);
  });

  socket.on('disconnect', () => {
    console.log(`Client disconnected: ${socket.id}`);
  });
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});