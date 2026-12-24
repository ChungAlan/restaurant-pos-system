import { Router } from 'express';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { pool } from '../db.js';
import { authenticate, requireRole } from '../middleware/auth.js';

function parseDays(raw: unknown): number {
  const num = Number(raw);
  if ([7, 30, 90].includes(num)) return num;
  return 7;
}

function escapeCsvCell(val: unknown): string {
  const str = String(val ?? '');
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function createAdminRouter() {
  const router = Router();

  // 以下 /admin/* 全部限定 ADMIN（老闆）角色存取
  router.use('/admin', authenticate, requireRole('ADMIN'));

  // 1. 營運報表核心數據（KPI + 每日營收 + 熱銷排行 + 尖峰時段 + 付款方式佔比）
  router.get('/admin/analytics', async (req, res) => {
    const days = parseDays(req.query.days);

    try {
      const [
        [kpiRows],
        [qtyRows],
        [dailyRows],
        [topItemRows],
        [hourlyRows],
        [paymentRows],
      ] = await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT
             COALESCE(SUM(amount_due), 0) AS total_revenue,
             COUNT(DISTINCT order_id) AS paid_order_count
           FROM payments
           WHERE paid_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)`,
          [days]
        ),
        pool.query<RowDataPacket[]>(
          `SELECT COALESCE(SUM(oi.quantity), 0) AS total_items_sold
           FROM order_items oi
           INNER JOIN orders o ON oi.order_id = o.id
           WHERE o.status = 'PAID'
             AND o.created_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)`,
          [days]
        ),
        pool.query<RowDataPacket[]>(
          `SELECT
             DATE_FORMAT(paid_at, '%Y-%m-%d') AS date,
             COALESCE(SUM(amount_due), 0) AS revenue,
             COUNT(DISTINCT order_id) AS order_count
           FROM payments
           WHERE paid_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
           GROUP BY DATE_FORMAT(paid_at, '%Y-%m-%d')
           ORDER BY date ASC`,
          [days]
        ),
        pool.query<RowDataPacket[]>(
          `SELECT
             oi.item_name_snapshot AS name,
             SUM(oi.quantity) AS total_qty,
             SUM(oi.unit_price_snapshot * oi.quantity) AS total_revenue
           FROM order_items oi
           INNER JOIN orders o ON oi.order_id = o.id
           WHERE o.status = 'PAID'
             AND o.created_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
           GROUP BY oi.item_name_snapshot
           ORDER BY total_qty DESC, total_revenue DESC
           LIMIT 8`,
          [days]
        ),
        pool.query<RowDataPacket[]>(
          `SELECT
             HOUR(created_at) AS hour_of_day,
             COUNT(*) AS order_count,
             COALESCE(SUM(total_amount), 0) AS revenue
           FROM orders
           WHERE status = 'PAID'
             AND created_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
           GROUP BY HOUR(created_at)
           ORDER BY hour_of_day ASC`,
          [days]
        ),
        pool.query<RowDataPacket[]>(
          `SELECT
             method,
             COUNT(*) AS count,
             COALESCE(SUM(amount_due), 0) AS total_amount
           FROM payments
           WHERE paid_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
           GROUP BY method
           ORDER BY total_amount DESC`,
          [days]
        ),
      ]);

      const totalRevenue = Number(kpiRows[0]?.total_revenue || 0);
      const paidOrderCount = Number(kpiRows[0]?.paid_order_count || 0);
      const totalItemsSold = Number(qtyRows[0]?.total_items_sold || 0);
      const avgOrderValue =
        paidOrderCount > 0 ? Number((totalRevenue / paidOrderCount).toFixed(1)) : 0;

      res.json({
        days,
        kpi: {
          totalRevenue,
          paidOrderCount,
          avgOrderValue,
          totalItemsSold,
        },
        dailyRevenue: dailyRows.map((r) => ({
          date: r.date,
          revenue: Number(r.revenue),
          orderCount: Number(r.order_count),
        })),
        topItems: topItemRows.map((r) => ({
          name: r.name,
          totalQty: Number(r.total_qty),
          totalRevenue: Number(r.total_revenue),
        })),
        hourlyDistribution: hourlyRows.map((r) => ({
          hour: `${String(r.hour_of_day).padStart(2, '0')}:00`,
          orderCount: Number(r.order_count),
          revenue: Number(r.revenue),
        })),
        paymentMethods: paymentRows.map((r) => ({
          method: r.method as 'CASH' | 'CARD' | 'LINE_PAY',
          count: Number(r.count),
          totalAmount: Number(r.total_amount),
        })),
      });
    } catch (error) {
      console.error('Failed to fetch analytics:', error);
      res.status(500).json({ message: '無法取得營運報表資料' });
    }
  });

  // 2. 匯出結帳明細 CSV（加上 UTF-8 BOM 確保 Excel 開啟中文不亂碼）
  router.get('/admin/analytics/export', async (req, res) => {
    const days = parseDays(req.query.days);

    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT
           DATE_FORMAT(p.paid_at, '%Y-%m-%d %H:%i:%s') AS paid_at,
           o.order_no,
           t.table_code,
           p.method,
           p.amount_due,
           p.amount_paid,
           p.change_given
         FROM payments p
         INNER JOIN orders o ON p.order_id = o.id
         INNER JOIN dining_tables t ON o.table_id = t.id
         WHERE p.paid_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
         ORDER BY p.paid_at DESC`,
        [days]
      );

      const header = ['結帳時間', '訂單編號', '桌號', '付款方式', '應付金額', '實收金額', '找零金額'];
      const lines = [
        header.join(','),
        ...rows.map((r) =>
          [
            r.paid_at,
            r.order_no,
            r.table_code,
            r.method,
            r.amount_due,
            r.amount_paid,
            r.change_given,
          ]
            .map(escapeCsvCell)
            .join(',')
        ),
      ];

      const csvWithBom = `\uFEFF${lines.join('\r\n')}`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="restaurant-revenue-${days}d.csv"`
      );
      res.send(csvWithBom);
    } catch (error) {
      console.error('Failed to export CSV:', error);
      res.status(500).json({ message: '匯出報表失敗' });
    }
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

    const parsedPrice = Number(price);
    if (!categoryId || !name?.trim() || !Number.isFinite(parsedPrice) || parsedPrice < 0) {
      res.status(400).json({ message: '請完整填寫分類、餐點名稱與正確售價' });
      return;
    }

    const parsedStock =
      stock === null || stock === undefined || String(stock) === ''
        ? null
        : Number(stock);

    if (parsedStock !== null && (!Number.isInteger(parsedStock) || parsedStock < 0)) {
      res.status(400).json({ message: '庫存必須為大於或等於 0 的整數，或留空代表不限量' });
      return;
    }

    try {
      const [result] = await pool.query<ResultSetHeader>(
        `INSERT INTO menu_items (category_id, name, description, price, stock, is_available)
         VALUES (?, ?, ?, ?, ?, 1)`,
        [categoryId, name.trim(), description?.trim() || null, parsedPrice, parsedStock]
      );
      res.status(201).json({ id: result.insertId, message: '新增餐點成功' });
    } catch (error) {
      console.error('Failed to create menu item:', error);
      res.status(500).json({ message: '新增餐點失敗' });
    }
  });

  // 5. 更新餐點價格、庫存或上下架狀態
  router.patch('/admin/menu/:id', async (req, res) => {
    const itemId = Number(req.params.id);
    const { price, stock, isAvailable } = req.body as {
      price?: number;
      stock?: number | null;
      isAvailable?: boolean;
    };

    if (!Number.isInteger(itemId)) {
      res.status(400).json({ message: '無效的餐點編號' });
      return;
    }

    const updates: string[] = [];
    const params: unknown[] = [];

    if (price !== undefined) {
      const parsedPrice = Number(price);
      if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
        res.status(400).json({ message: '售價格式錯誤' });
        return;
      }
      updates.push('price = ?');
      params.push(parsedPrice);
    }

    if (stock !== undefined) {
      if (stock === null) {
        updates.push('stock = NULL');
      } else {
        const parsedStock = Number(stock);
        if (!Number.isInteger(parsedStock) || parsedStock < 0) {
          res.status(400).json({ message: '庫存必須為非負整數' });
          return;
        }
        updates.push('stock = ?');
        params.push(parsedStock);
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
      await pool.query(`UPDATE menu_items SET ${updates.join(', ')} WHERE id = ?`, params);
      res.json({ message: '餐點更新成功' });
    } catch (error) {
      console.error('Failed to update menu item:', error);
      res.status(500).json({ message: '更新餐點失敗' });
    }
  });

  return router;
}