import { json, Router } from 'express';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { Server } from 'socket.io';
import { readMenu, saveMenuItem } from '../menu.js';
import { saveGroup } from '../modifiers.js';
import { OrderError, transaction } from '../orders.js';
import { getAnalytics, parseDays, revenueCsv } from '../analytics.js';
import { pool } from '../db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { registerStaff } from '../staff.js';
import { registerInventory } from '../inventory.js';
import { getOperations } from '../operations.js';

function categoryFields(body: { name?: string; sortOrder?: number }) {
  const { name, sortOrder } = body;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 50 ||
      typeof sortOrder !== 'number' || !Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    throw new OrderError(400, '請填寫分類名稱及 0 到 9999 的排序數字');
  }
  return [name.trim(), sortOrder];
}

function parseId(raw: string) {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new OrderError(400, '無效的編號');
  }
  return id;
}

export function createAdminRouter(io: Server) {
  const router = Router();

  // 以下 /admin/* 全部限定 ADMIN（老闆）角色存取
  router.use('/admin', authenticate, requireRole('ADMIN'));
  router.use('/admin/menu', json({ limit: '7mb' }));
  router.use('/admin', json());
  registerStaff(router, io);
  registerInventory(router, io);

  router.get('/admin/operations', async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await getOperations(parseDays(req.query.days)));
  });

  router.get('/admin/analytics', async (req, res) => {
    res.json(await getAnalytics(parseDays(req.query.days)));
  });

  router.get('/admin/analytics/export', async (req, res) => {
    const csv = await revenueCsv(parseDays(req.query.days), req.query.snapshot);
    res.attachment(csv.filename).type('text/csv; charset=utf-8').send(csv.content);
  });

  router.post('/admin/categories', async (req, res) => {
    const [created] = await pool.execute<ResultSetHeader>(
      'INSERT INTO categories (name, sort_order) VALUES (?, ?)', categoryFields(req.body ?? {})
    );
    io.emit('menu_updated');
    res.status(201).json({ id: created.insertId });
  });

  router.patch('/admin/categories/:id', async (req, res) => {
    const [result] = await pool.execute<ResultSetHeader>(
      'UPDATE categories SET name = ?, sort_order = ? WHERE id = ?',
      [...categoryFields(req.body ?? {}), parseId(req.params.id)]
    );
    if (!result.affectedRows) {
      throw new OrderError(404, '找不到分類');
    }
    io.emit('menu_updated');
    res.json({ message: '分類已更新' });
  });

  router.delete('/admin/categories/:id', async (req, res) => {
    const id = parseId(req.params.id);
    await transaction(async connection => {
      const [rows] = await connection.query<RowDataPacket[]>('SELECT id FROM categories WHERE id = ? FOR UPDATE', [id]);
      if (!rows.length) {
        throw new OrderError(404, '找不到分類');
      }
      const [items] = await connection.query<RowDataPacket[]>('SELECT id FROM menu_items WHERE category_id = ? LIMIT 1', [id]);
      if (items.length) {
        throw new OrderError(409, '請先將此分類的所有餐點移到其他分類，包含已下架餐點');
      }
      await connection.execute('DELETE FROM categories WHERE id = ?', [id]);
    });
    io.emit('menu_updated');
    res.json({ message: '已刪除空分類' });
  });

  router.post('/admin/groups', async (req, res) => {
    const id = await saveGroup(req.body ?? {});
    io.emit('menu_updated');
    res.status(201).json({ id });
  });

  router.put('/admin/groups/:id', async (req, res) => {
    const id = await saveGroup(req.body ?? {}, parseId(req.params.id));
    io.emit('menu_updated');
    res.json({ id });
  });

  router.delete('/admin/groups/:id', async (req, res) => {
    try {
      const [result] = await pool.execute<ResultSetHeader>(
        'DELETE FROM modifier_groups WHERE id = ?', [parseId(req.params.id)]
      );
      if (!result.affectedRows) {
        throw new OrderError(404, '找不到群組');
      }
    } catch (error) {
      if ((error as { code?: string }).code === 'ER_ROW_IS_REFERENCED_2') {
        throw new OrderError(409, '請先從所有餐點移除此群組');
      }
      throw error;
    }
    io.emit('menu_updated');
    res.json({ message: '群組已刪除' });
  });

  router.get('/admin/menu', async (_req, res) => {
    res.json(await readMenu(true));
  });

  router.post('/admin/menu', async (req, res) => {
    const id = await saveMenuItem(req.body ?? {});
    io.emit('menu_updated');
    res.status(201).json({ id, message: '新增餐點成功' });
  });

  router.patch('/admin/menu/:id', async (req, res) => {
    const id = await saveMenuItem(req.body ?? {}, parseId(req.params.id));
    io.emit('menu_updated');
    res.json({ id, message: '餐點設定已更新' });
  });

  return router;
}
