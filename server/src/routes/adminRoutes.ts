import { Router } from 'express';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { Server } from 'socket.io';
import { validMoney } from '../orders.js';
import { getAnalytics, parseDays, revenueCsv } from '../analytics.js';
import { pool } from '../db.js';
import { authenticate, requireRole } from '../middleware/auth.js';

export function createAdminRouter(io: Server) {
  const router = Router();

  // 以下 /admin/* 全部限定 ADMIN（老闆）角色存取
  router.use('/admin', authenticate, requireRole('ADMIN'));

  router.get('/admin/analytics', async (req, res) => {
    res.json(await getAnalytics(parseDays(req.query.days)));
  });

  router.get('/admin/analytics/export', async (req, res) => {
    const csv = await revenueCsv(parseDays(req.query.days), req.query.snapshot);
    res.attachment(csv.filename).type('text/csv; charset=utf-8').send(csv.content);
  });

  // 3. 取得完整菜單清單（含已下架餐點，供老闆管理）
  router.get('/admin/menu', async (_req, res) => {
    try {
      const [[categories], [items]] = await Promise.all([
        pool.query<RowDataPacket[]>(
          'SELECT id, name, sort_order FROM categories ORDER BY sort_order ASC'
        ),
        pool.query<RowDataPacket[]>(
          `SELECT id, category_id, name, description, price, stock, is_available
           FROM menu_items
           ORDER BY category_id ASC, id ASC`
        ),
      ]);
      res.json({
        categories,
        items: items.map((i) => ({ ...i, price: Number(i.price) })),
      });
    } catch (error) {
      console.error('Failed to fetch admin menu:', error);
      res.status(500).json({ message: '無法取得菜單資料' });
    }
  });

  // 4. 新增餐點品項
  router.post('/admin/menu', async (req, res) => {
    const { categoryId, name, description, price, stock } = req.body as {
      categoryId?: number;
      name?: string;
      description?: string;
      price?: number;
      stock?: number | null;
    };

    if (!categoryId || !name?.trim() || !validMoney(price)) {
      res.status(400).json({ message: '請完整填寫分類、餐點名稱與正確售價' });
      return;
    }

    const parsedStock =
      stock === null || stock === undefined || String(stock) === ''
        ? null
        : Number(stock);

    if (parsedStock !== null && (!Number.isSafeInteger(parsedStock) || parsedStock < 0 || parsedStock > 2_147_483_647)) {
      res.status(400).json({ message: '庫存必須為大於或等於 0 的整數，或留空代表不限量' });
      return;
    }

    try {
      const [result] = await pool.query<ResultSetHeader>(
        `INSERT INTO menu_items (category_id, name, description, price, stock, is_available)
         VALUES (?, ?, ?, ?, ?, 1)`,
        [categoryId, name.trim(), description?.trim() || null, price, parsedStock]
      );
      io.emit('menu_updated');
      res.status(201).json({ id: result.insertId, message: '新增餐點成功' });
    } catch (error) {
      console.error('Failed to create menu item:', error);
      res.status(500).json({ message: '新增餐點失敗' });
    }
  });

  // 5. 更新餐點價格、庫存或上下架狀態
  router.patch('/admin/menu/:id', async (req, res) => {
    const itemId = Number(req.params.id);
    const { price, stock, expectedStock, isAvailable } = req.body as {
      price?: number;
      stock?: number | null;
      expectedStock?: number | null;
      isAvailable?: boolean;
    };

    if (!Number.isInteger(itemId)) {
      res.status(400).json({ message: '無效的餐點編號' });
      return;
    }

    const updates: string[] = [];
    const params: unknown[] = [];

    if (price !== undefined) {
      if (!validMoney(price)) {
        res.status(400).json({ message: '售價格式錯誤' });
        return;
      }
      updates.push('price = ?');
      params.push(price);
    }

    if (stock !== undefined) {
      if (expectedStock !== null && !Number.isSafeInteger(expectedStock)) {
        res.status(400).json({ message: '請提供調整前的庫存' });
        return;
      }
      if (stock === null) {
        updates.push('stock = NULL');
      } else {
        if (!Number.isSafeInteger(stock) || stock < 0 || stock > 2_147_483_647) {
          res.status(400).json({ message: '庫存必須為非負整數' });
          return;
        }
        updates.push('stock = ?');
        params.push(stock);
      }
    }

    if (isAvailable !== undefined) {
      updates.push('is_available = ?');
      params.push(isAvailable ? 1 : 0);
    }

    if (updates.length === 0) {
      res.status(400).json({ message: '沒有要更新的欄位' });
      return;
    }

    try {
      params.push(itemId);
      let condition = 'id = ?';
      if (stock !== undefined) {
        condition += ' AND stock <=> ?';
        params.push(expectedStock);
      }
      const [result] = await pool.query<ResultSetHeader>(
        `UPDATE menu_items SET ${updates.join(', ')} WHERE ${condition}`, params
      );
      if (result.affectedRows === 0) {
        res.status(409).json({ message: '庫存或品項已變更，請核對最新菜單再調整' });
        return;
      }
      io.emit('menu_updated');
      res.json({ message: '餐點更新成功' });
    } catch (error) {
      console.error('Failed to update menu item:', error);
      res.status(500).json({ message: '更新餐點失敗' });
    }
  });

  return router;
}
