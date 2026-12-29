import { json, Router } from 'express';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { Server } from 'socket.io';
import { readMenu, saveMenuItem } from '../menu.js';
import { saveGroup } from '../modifiers.js';
import { OrderError, parseId, transaction } from '../orders.js';
import { getAnalytics, parseDays, revenueCsv } from '../analytics.js';
import { pool } from '../db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { registerStaff } from '../staff.js';
import { registerInventory } from '../inventory.js';
import { getOperations } from '../operations.js';

/**
 * 驗證分類名稱和顯示順序並組成寫入參數。
 * @param body 管理者提交的分類資料
 */
function categoryFields(body: { name?: string; sortOrder?: number }) {
  const { name, sortOrder } = body; // 送出的分類名稱及排序值。
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 50 ||
      typeof sortOrder !== 'number' || !Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    throw new OrderError(400, '請填寫分類名稱及 0 到 9999 的排序數字');
  }
  return [name.trim(), sortOrder];
}

/**
 * 建立營運、菜單、員工和庫存路由，統一限制管理員權限。
 * @param io 發布菜單與管理異動的即時服務
 */
export function createAdminRouter(io: Server) {
  const router = Router(); // 先驗證管理員再解析對應大小的請求內容。

  // 以下 /admin/* 全部限定 ADMIN（老闆）角色存取
  router.use('/admin', authenticate, requireRole('ADMIN'));
  router.use('/admin/menu', json({ limit: '7mb' }));
  router.use('/admin', json());
  registerStaff(router, io);
  registerInventory(router, io);

  // 依 req.query.days 決定期間，透過 res 回傳前後期營運指標。
  router.get('/admin/operations', async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await getOperations(parseDays(req.query.days)));
  });

  // 依 req.query.days 統計銷售，以 res 回傳圖表資料和匯出版本。
  router.get('/admin/analytics', async (req, res) => {
    res.json(await getAnalytics(parseDays(req.query.days)));
  });

  // 核對 req 內的區間與報表版本，再用 res 下載對應的營收 CSV。
  router.get('/admin/analytics/export', async (req, res) => {
    // 經報表版本核對的匯出資料。
    const csv = await revenueCsv(parseDays(req.query.days), req.query.snapshot);
    res.attachment(csv.filename).type('text/csv; charset=utf-8').send(csv.content);
  });

  // 依 req.body 建立分類，以 res 回傳新編號並通知各工作台更新。
  router.post('/admin/categories', async (req, res) => {
    // 新增分類的編號來源。
    const [created] = await pool.execute<ResultSetHeader>(
      'INSERT INTO categories (name, sort_order) VALUES (?, ?)', categoryFields(req.body ?? {})
    );
    io.emit('menu_updated');
    res.status(201).json({ id: created.insertId });
  });

  // 以 req 的分類編號修改名稱與排序，確認資料存在才透過 res 回報成功。
  router.patch('/admin/categories/:id', async (req, res) => {
    // 用來確認分類是否存在的更新結果。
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

  // 鎖定 req.params.id 指定的分類，確認已無餐點使用後刪除並用 res 回覆。
  router.delete('/admin/categories/:id', async (req, res) => {
    const id = parseId(req.params.id); // 準備移除的分類編號。
    await transaction(/* 先鎖定分類再檢查是否仍被使用 */ async connection => {
      // 鎖定後查出的分類紀錄。
      const [rows] = await connection.query<RowDataPacket[]>('SELECT id FROM categories WHERE id = ? FOR UPDATE', [id]);
      if (!rows.length) {
        throw new OrderError(404, '找不到分類');
      }
      // 仍屬於此分類的餐點，存在時不能刪除。
      const [items] = await connection.query<RowDataPacket[]>('SELECT id FROM menu_items WHERE category_id = ? LIMIT 1', [id]);
      if (items.length) {
        throw new OrderError(409, '請先將此分類的所有餐點移到其他分類，包含已下架餐點');
      }
      await connection.execute('DELETE FROM categories WHERE id = ?', [id]);
    });
    io.emit('menu_updated');
    res.json({ message: '已刪除空分類' });
  });

  // 由 req.body 建立規格與加價選項，以 res 回傳群組編號。
  router.post('/admin/groups', async (req, res) => {
    const id = await saveGroup(req.body ?? {}); // 新建立的規格群組編號。
    io.emit('menu_updated');
    res.status(201).json({ id });
  });

  // 核對 req 內的群組編號及版本，更新後以 res 回傳群組編號。
  router.put('/admin/groups/:id', async (req, res) => {
    const id = await saveGroup(req.body ?? {}, parseId(req.params.id)); // 成功更新的規格群組編號。
    io.emit('menu_updated');
    res.json({ id });
  });

  // 刪除 req 指定的規格群組，仍有餐點使用時以 res 說明衝突。
  router.delete('/admin/groups/:id', async (req, res) => {
    try {
      // 從影響列數判斷規格群組是否存在。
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

  // 用 res 提供含下架品項的後台菜單。
  router.get('/admin/menu', async (_req, res) => {
    res.json(await readMenu(true));
  });

  // 驗證 req.body 的餐點及照片，建立後以 res 回傳餐點編號。
  router.post('/admin/menu', async (req, res) => {
    const id = await saveMenuItem(req.body ?? {}); // 新增成功後可供編輯的餐點編號。
    io.emit('menu_updated');
    res.status(201).json({ id, message: '新增餐點成功' });
  });

  // 套用 req 指定的餐點變更，以 res 確認更新並通知各端重讀菜單。
  router.patch('/admin/menu/:id', async (req, res) => {
    const id = await saveMenuItem(req.body ?? {}, parseId(req.params.id)); // 完成更新的餐點編號。
    io.emit('menu_updated');
    res.json({ id, message: '餐點設定已更新' });
  });

  return router;
}
