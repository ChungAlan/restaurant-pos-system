import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { OrderError } from './orders.js';

interface Usage extends RowDataPacket {
  ingredient_id: number; order_item_id: number; quantity: number; unit_cost?: string;
}

// 訂單已鎖定餐點，配方不會在本次下單中被改寫。依原料編號鎖定，跨品項合計後再扣庫存。
async function applyUsage(connection: PoolConnection, rows: Usage[], restoredBy?: number) {
  if (!rows.length) {
    return;
  }
  const totals = new Map<number, number>();
  const factor = restoredBy ? 1 : -1;
  for (const row of rows) {
    totals.set(row.ingredient_id, (totals.get(row.ingredient_id) ?? 0) + factor * row.quantity);
  }
  const [stocks] = await connection.query<RowDataPacket[]>(
    'SELECT id, name, stock, unit_cost FROM ingredients WHERE id IN (?) ORDER BY id FOR UPDATE', [[...totals.keys()]]
  );
  const prices = new Map(stocks.map(row => [row.id, row.unit_cost]));
  for (const row of stocks) {
    const balance = Number(row.stock) + totals.get(row.id)!;
    if (balance < 0) {
      throw new OrderError(409, '餐點共用食材不足，請重新確認數量');
    }
    await connection.execute('UPDATE ingredients SET stock = ?, revision = revision + 1 WHERE id = ?', [balance, row.id]);
  }
  const changes = rows.map(row => [
    row.ingredient_id, row.order_item_id, restoredBy ?? null, restoredBy ? 'RESTORE' : 'CONSUME',
    factor * row.quantity, row.unit_cost ?? prices.get(row.ingredient_id), restoredBy ? '取消未開工餐點' : '點餐扣料',
  ]);
  await connection.query(
    'INSERT INTO ingredient_movements (ingredient_id, order_item_id, actor_id, kind, delta, unit_cost, reason) VALUES ?',
    [changes]
  );
}

export async function consumeIngredients(connection: PoolConnection, orderId: number) {
  const [rows] = await connection.query<Usage[]>(
    `SELECT oi.id AS order_item_id, r.ingredient_id, oi.quantity * r.quantity AS quantity
     FROM order_items oi JOIN recipes r ON r.menu_item_id = oi.menu_item_id
     WHERE oi.order_id = ?`, [orderId]
  );
  await applyUsage(connection, rows);
}

export async function restoreIngredients(connection: PoolConnection, orderId: number, actorId: number) {
  const [rows] = await connection.query<Usage[]>(
    `SELECT m.order_item_id, m.ingredient_id, -m.delta AS quantity, m.unit_cost
     FROM order_items oi JOIN ingredient_movements m ON m.order_item_id = oi.id
     WHERE oi.order_id = ? AND oi.status = 'PENDING' AND m.kind = 'CONSUME'`, [orderId]
  );
  await applyUsage(connection, rows, actorId);
}
