import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { OrderError } from './orders.js';

interface Usage extends RowDataPacket {
  ingredient_id: number; order_item_id: number; quantity: number; unit_cost?: string;
}

/**
 * 合併同種食材的用量並依編號鎖定庫存，任一食材不足就中止交易。
 * 訂單已鎖定餐點，配方不會在本次下單中被改寫。依原料編號鎖定，跨品項合計後再扣庫存。
 * @param connection 下單或取消所用的交易連線
 * @param rows 逐行的食材用量及歷史成本
 * @param restoredBy 取消時的操作人編號，省略時執行扣料
 */
async function applyUsage(connection: PoolConnection, rows: Usage[], restoredBy?: number) {
  if (!rows.length) {
    return;
  }
  const totals = new Map<number, number>(); // 每種食材本次淨變動的數量。
  const factor = restoredBy ? 1 : -1; // 取消時加回庫存，出單時扣除。
  // 逐行累計同一食材的需求。
  for (const row of rows) {
    totals.set(row.ingredient_id, (totals.get(row.ingredient_id) ?? 0) + factor * row.quantity);
  }
  // 依固定順序鎖定的庫存和單位成本。
  const [stocks] = await connection.query<RowDataPacket[]>(
    'SELECT id, name, stock, unit_cost FROM ingredients WHERE id IN (?) ORDER BY id FOR UPDATE', [[...totals.keys()]]
  );
  // 以食材編號對照本次下單成本。
  const prices = new Map(stocks.map(/* 以編號索引鎖定時的成本 */ row => [row.id, row.unit_cost]));
  // 逐一核對被鎖定的食材。
  for (const row of stocks) {
    const balance = Number(row.stock) + totals.get(row.id)!; // 套用整張訂單後預計剩餘的數量。
    if (balance < 0) {
      throw new OrderError(409, '餐點共用食材不足，請重新確認數量');
    }
    await connection.execute('UPDATE ingredients SET stock = ?, revision = revision + 1 WHERE id = ?', [balance, row.id]);
  }
  // 逐行保留用量與成本的庫存流水紀錄。
  const changes = rows.map(/* 回補沿用歷史成本，首次扣料取現價 */ row => [
    row.ingredient_id, row.order_item_id, restoredBy ?? null, restoredBy ? 'RESTORE' : 'CONSUME',
    factor * row.quantity, row.unit_cost ?? prices.get(row.ingredient_id), restoredBy ? '取消未開工餐點' : '點餐扣料',
  ]);
  await connection.query(
    'INSERT INTO ingredient_movements (ingredient_id, order_item_id, actor_id, kind, delta, unit_cost, reason) VALUES ?',
    [changes]
  );
}

/**
 * 依訂單份數和當下配方計算食材需求。
 * @param connection 下單交易連線
 * @param orderId 已寫入明細的訂單編號
 */
export async function consumeIngredients(connection: PoolConnection, orderId: number) {
  // 餐點份數乘以每份配方用量的結果。
  const [rows] = await connection.query<Usage[]>(
    `SELECT oi.id AS order_item_id, r.ingredient_id, oi.quantity * r.quantity AS quantity
     FROM order_items oi JOIN recipes r ON r.menu_item_id = oi.menu_item_id
     WHERE oi.order_id = ?`, [orderId]
  );
  await applyUsage(connection, rows);
}

/**
 * 依原始扣料紀錄回補未開工餐點，不受後續修改配方影響。
 * @param connection 取消訂單的交易連線
 * @param orderId 取消的訂單編號
 * @param actorId 執行取消的員工編號
 */
export async function restoreIngredients(connection: PoolConnection, orderId: number, actorId: number) {
  // 原始扣料的反向數量及當時的成本。
  const [rows] = await connection.query<Usage[]>(
    `SELECT m.order_item_id, m.ingredient_id, -m.delta AS quantity, m.unit_cost
     FROM order_items oi JOIN ingredient_movements m ON m.order_item_id = oi.id
     WHERE oi.order_id = ? AND oi.status = 'PENDING' AND m.kind = 'CONSUME'`, [orderId]
  );
  await applyUsage(connection, rows, actorId);
}
