import type { Router } from 'express';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Server } from 'socket.io';
import { audit } from './audit.js';
import type { AuthRequest } from './middleware/auth.js';
import { OrderError, parseId, transaction, validMoney } from './orders.js';
import { verifyAdmin } from './staff.js';

/**
 * 驗證輸入是範圍內的整數。
 * @param value 待檢查的數值
 * @param min 允許的最小值
 * @param max 允許的最大值
 */
function integer(value: unknown, min = 0, max = 1_000_000_000): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * 檢查庫存量、警戒值和單位成本。
 * @param body 由管理頁送出的食材資料
 */
function quantities(body: Record<string, unknown>) {
  const { stock, threshold, unitCost } = body; // 表單中的數量、低庫存警戒值和單位成本。
  if (!integer(stock) || !integer(threshold) || !validMoney(unitCost)) {
    throw new OrderError(400, '數量與安全存量請填非負整數，單位成本最多兩位小數');
  }
  return { stock, threshold, unitCost };
}

/** 讀取食材、餐點、配方和近期進出紀錄。 */
async function inventory() {
  return transaction(/* 以一致的交易快照讀取庫存相關資料 */ async connection => {
    // 含庫存、成本與版本的原料清單。
    const [ingredients] = await connection.query<RowDataPacket[]>(
      'SELECT id, name, unit, stock, threshold, unit_cost AS unitCost, revision FROM ingredients ORDER BY id'
    );
    // 可設定配方的餐點。
    const [items] = await connection.query<RowDataPacket[]>('SELECT id, name, revision FROM menu_items ORDER BY id');
    // 每道餐點對應的原料與單份用量。
    const [recipes] = await connection.query<RowDataPacket[]>(
      'SELECT menu_item_id AS itemId, ingredient_id AS ingredientId, quantity FROM recipes ORDER BY menu_item_id, ingredient_id'
    );
    // 近期食材異動及操作人紀錄。
    const [movements] = await connection.query<RowDataPacket[]>(
      `SELECT m.id, i.name, i.unit, m.delta, m.reason, m.created_at, o.order_no, u.username
       FROM ingredient_movements m JOIN ingredients i ON i.id = m.ingredient_id
       LEFT JOIN users u ON u.id = m.actor_id LEFT JOIN order_items oi ON oi.id = m.order_item_id
       LEFT JOIN orders o ON o.id = oi.order_id ORDER BY m.id DESC LIMIT 60`
    );
    return { ingredients: ingredients.map(/* 將資料庫成本字串轉成數字 */ row => ({ ...row, unitCost: Number(row.unitCost) })), items, recipes, movements };
  }, 'read');
}

/**
 * 掛載食材盤點和配方維護操作。
 * @param router 已限制管理員使用的路由
 * @param io 通知各工作台重新取得可售量的即時服務
 */
export function registerInventory(router: Router, io: Server) {
  // 透過 res 回傳最新的食材、配方和庫存異動，不讓瀏覽器沿用舊快照。
  router.get('/admin/inventory', async (_req, res) => {
    res.set('Cache-Control', 'no-store').json(await inventory());
  });

  // 從 req.body 讀取食材名稱、單位和起始庫存，建檔後以 res 回傳編號。
  router.post('/admin/ingredients', async (req: AuthRequest, res) => {
    const { name, unit } = req.body ?? {}; // 新食材的名稱與計量單位。
    // 驗證後的初始庫存、警戒量和成本。
    const { stock, threshold, unitCost } = quantities(req.body ?? {});
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60 ||
        typeof unit !== 'string' || !unit.trim() || unit.trim().length > 8) {
      throw new OrderError(400, '請確認食材名稱及單位');
    }
    // 成功建立的食材編號。
    const id = await transaction(/* 同步建立食材及首次進貨紀錄 */ async connection => {
      const actor = await verifyAdmin(connection, req.staff!); // 負責建檔的管理員。
      // 可供首次入庫紀錄使用的新增結果。
      const [row] = await connection.execute<ResultSetHeader>(
        'INSERT INTO ingredients (name, unit, stock, threshold, unit_cost) VALUES (?,?,?,?,?)',
        [name.trim(), unit.trim(), stock, threshold, unitCost]
      );
      await connection.execute(
        `INSERT INTO ingredient_movements (ingredient_id, actor_id, kind, delta, unit_cost, reason)
         VALUES (?, ?, 'CREATE', ?, ?, '期初庫存')`, [row.insertId, actor, stock, unitCost]
      );
      return row.insertId;
    });
    io.emit('menu_updated');
    res.status(201).json({ id });
  });

  // 依 req 中的食材編號、版本和原因執行盤點，用 res 確認結果。
  router.patch('/admin/ingredients/:id', async (req: AuthRequest, res) => {
    const id = parseId(req.params.id); // 待調整的食材編號。
    const { reason, revision } = req.body ?? {}; // 本次盤點原因及畫面讀取的版本。
    const { stock, threshold, unitCost } = quantities(req.body ?? {}); // 調整後的庫存與成本設定。
    if (!integer(id, 1) || typeof reason !== 'string' || !reason.trim() || reason.length > 100) {
      throw new OrderError(400, '請填寫異動原因，最多 100 字');
    }
    await transaction(/* 鎖定食材後寫入差額及操作紀錄 */ async connection => {
      const actor = await verifyAdmin(connection, req.staff!); // 本次盤點的管理員。
      // 鎖定後用來核對版本與計算差額的食材。
      const [[row]] = await connection.query<RowDataPacket[]>('SELECT stock, revision FROM ingredients WHERE id = ? FOR UPDATE', [id]);
      if (!row || row.revision !== revision) {
        throw new OrderError(409, '庫存已經變更，請重新選擇食材後盤點');
      }
      await connection.execute(
        'UPDATE ingredients SET stock = ?, threshold = ?, unit_cost = ?, revision = revision + 1 WHERE id = ?',
        [stock, threshold, unitCost, id]
      );
      await connection.execute(
        `INSERT INTO ingredient_movements (ingredient_id, actor_id, kind, delta, unit_cost, reason)
         VALUES (?, ?, 'ADJUST', ?, ?, ?)`, [id, actor, stock - row.stock, unitCost, reason.trim()]
      );
    });
    io.emit('menu_updated');
    res.json({ message: '已更新庫存' });
  });

  // 以 req 指定的餐點和完整用量清單替換配方，成功後透過 res 確認。
  router.put('/admin/recipes/:id', async (req: AuthRequest, res) => {
    const id = parseId(req.params.id); // 要設定配方的餐點編號。
    const { revision, parts } = req.body ?? {}; // 餐點版本及每份所需的各種原料。
    if (!integer(id, 1) || !Array.isArray(parts) || parts.length > 100 ||
        parts.some(/* 攔下無效食材編號或用量 */ part => !integer(part?.ingredientId, 1) || !integer(part?.quantity, 1, 1_000_000)) ||
        new Set(parts.map(/* 取得原料編號以檢查是否重複 */ part => part.ingredientId)).size !== parts.length) {
      throw new OrderError(400, '每份配方請填正整數用量，最多 100 種不重複的食材');
    }
    await transaction(/* 核對餐點版本後一次替換配方 */ async connection => {
      const actor = await verifyAdmin(connection, req.staff!); // 修改配方的管理員。
      // 由異動列數確認餐點版本是否仍然有效。
      const [changed] = await connection.execute<ResultSetHeader>(
        'UPDATE menu_items SET revision = revision + 1 WHERE id = ? AND revision = ?', [id, revision ?? null]
      );
      if (!changed.affectedRows) {
        throw new OrderError(409, '餐點已經變更，請重新選擇餐點');
      }
      await connection.execute('DELETE FROM recipes WHERE menu_item_id = ?', [id]);
      if (parts.length) {
        // 核對提交的原料是否全部存在。
        const [found] = await connection.query<RowDataPacket[]>('SELECT id FROM ingredients WHERE id IN (?)',
          [parts.map(/* 取出需要確認存在的食材編號 */ part => part.ingredientId)]);
        if (found.length !== parts.length) {
          throw new OrderError(400, '找不到指定食材');
        }
        await connection.query('INSERT INTO recipes (menu_item_id, ingredient_id, quantity) VALUES ?',
          [parts.map(/* 整理為餐點、食材和單份用量 */ part => [id, part.ingredientId, part.quantity])]);
      }
      await audit(connection, actor, '調整配方', '餐點 #' + id, `使用 ${parts.length} 種食材`);
    });
    io.emit('menu_updated');
    res.json({ message: '已更新配方' });
  });
}
