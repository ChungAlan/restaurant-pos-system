import { audit } from './audit.js';
import { restoreIngredients } from './ingredients.js';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { sessionUser, type StaffSession } from './middleware/auth.js';
import { lockTable, OrderError, transaction, type OrderRow, type OrderStatus, type Station } from './orders.js';

interface Line extends RowDataPacket {
  id: number;
  station: Station;
  status: OrderStatus;
}

export function changeAvailability(staff: StaffSession, id: number, input: Record<string, unknown>) {
  const { soldOut, expectedRevision } = input;
  if (!Number.isSafeInteger(id) || id <= 0 || typeof soldOut !== 'boolean' ||
      typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 1 || Object.keys(input).length !== 2) {
    throw new OrderError(400, '請只提供售完狀態和品項版本');
  }
  return transaction(async connection => {
    // 只更新在架品項的廚房標記，與老闆編輯共用同一個版本。
    const [result] = await connection.execute<ResultSetHeader>(
      `UPDATE menu_items SET kitchen_sold_out = ?, revision = revision + 1
       WHERE id = ? AND is_available = 1 AND revision = ? AND kitchen_sold_out <> ?`,
      [soldOut, id, expectedRevision, soldOut]
    );
    if (!result.affectedRows) {
      throw new OrderError(409, '餐點已變更或下架，請重新確認');
    }
    if (!await sessionUser(staff.id, staff.user.id, 'KITCHEN', connection)) {
      throw new OrderError(401, '登入已失效，請重新登入');
    }
  });
}

interface Change {
  status: OrderStatus;
  expectedStatus?: OrderStatus;
  expectedPendingIds?: number[];
}

const transitions: Record<OrderStatus, OrderStatus[]> = {
  PENDING: ['PREPARING', 'CANCELLED'],
  PREPARING: ['READY', 'CANCELLED'],
  READY: ['SERVED'],
  SERVED: [],
  PAID: [],
  CANCELLED: [],
};

async function restoreStock(connection: PoolConnection, orderId: number) {
  const [items] = await connection.query<RowDataPacket[]>(
    `SELECT menu_item_id, SUM(quantity) AS qty FROM order_items
     WHERE order_id = ? AND status = 'PENDING' AND (stock_deducted = 1 OR stock_deducted IS NULL)
     GROUP BY menu_item_id ORDER BY menu_item_id`, [orderId]
  );
  for (const item of items) {
    await connection.query(
      'UPDATE menu_items SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL',
      [item.qty, item.menu_item_id]
    );
  }
}

export function changeStatus(staff: StaffSession, orderId: number, change: Change, itemId?: number) {
  const { status, expectedStatus } = change;
  const single = itemId !== undefined;
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || (single && (!Number.isSafeInteger(itemId) || itemId <= 0)) ||
      typeof status !== 'string' || !Object.hasOwn(transitions, status) ||
      ((single || status === 'CANCELLED') && !expectedStatus)) {
    throw new OrderError(400, '編號或狀態無效，逐項操作和取消時請提供原狀態');
  }
  const allowed = staff.user.role === 'KITCHEN'
    ? status === 'PREPARING' || status === 'READY'
    : status === 'SERVED' || (!single && status === 'CANCELLED');
  if (!allowed) {
    throw new OrderError(403, '此職務無權執行這項訂單操作');
  }

  return transaction(async connection => {
    // 與加點、上菜及結帳使用相同鎖定順序，鎖桌後再核對桌次與人員。
    const [lookup] = await connection.query<RowDataPacket[]>('SELECT table_id FROM orders WHERE id = ?', [orderId]);
    const [found] = lookup;
    if (!found) {
      throw new OrderError(404, '找不到該筆訂單');
    }
    const table = await lockTable(connection, found.table_id);
    if (!await sessionUser(staff.id, staff.user.id, staff.user.role, connection)) {
      throw new OrderError(401, '登入已失效，請重新登入');
    }
    const [rows] = await connection.query<OrderRow[]>(
      `SELECT order_no, status FROM orders
       WHERE id = ? AND table_id = ? AND session_token = ? FOR UPDATE`,
      [orderId, table.id, table.session_token]
    );
    const [order] = rows;
    if (!order || table.status !== 'OCCUPIED' || !transitions[order.status].length) {
      throw new OrderError(409, '訂單已更新或結束，請確認最新進度');
    }
    const [lines] = await connection.query<Line[]>(
      'SELECT id, station, status FROM order_items WHERE order_id = ? ORDER BY id FOR UPDATE', [orderId]
    );
    if (status === 'CANCELLED' && lines.some(line => line.status === 'SERVED')) {
      throw new OrderError(409, '已有餐點送達，無法取消整單');
    }
    const targets = lines.filter(line => single ? line.id === itemId : line.status !== 'SERVED');
    const previous = single ? targets[0]?.status : order.status;
    if (!previous || !targets.length || (expectedStatus !== undefined && previous !== expectedStatus) ||
        !transitions[previous].includes(status)) {
      throw new OrderError(409, '訂單狀態已改變或無法執行此操作，請確認最新進度');
    }
    if (status !== 'CANCELLED' && targets.some(line => line.status !== previous)) {
      throw new OrderError(409, '餐點製作進度不同，請逐項操作');
    }
    // 確認取消期間，即使整單仍在製作中，也可能已有另一站接走新項目。
    const pending = lines.filter(line => line.status === 'PENDING');
    const expected = change.expectedPendingIds;
    if (status === 'CANCELLED' && (expected !== undefined || (order.status === 'PREPARING' && pending.length))) {
      const ids = new Set(pending.map(line => line.id));
      if (!Array.isArray(expected) || expected.length !== ids.size || !expected.every(id => ids.delete(id))) {
        throw new OrderError(409, '未開工的品項已變更，請重新確認取消範圍');
      }
    }
    const restocked = status === 'CANCELLED' && pending.length > 0;
    if (status === 'CANCELLED') {
      await audit(connection, staff.user.id, '取消訂單', '訂單 #' + orderId, `取消 ${targets.length} 項，未動工 ${pending.length} 項`);
    }
    if (restocked) {
      await restoreStock(connection, orderId);
      await restoreIngredients(connection, orderId, staff.user.id);
    }
    const time = status === 'PREPARING' ? ', started_at = NOW(3)' : status === 'READY' ? ', ready_at = NOW(3)' :
      status === 'SERVED' ? ', served_at = NOW(3), served_by = ?' : '';
    await connection.query(
      `UPDATE order_items SET status = ?${time} WHERE order_id = ? AND id IN (?)`,
      [status, ...(status === 'SERVED' ? [staff.user.id] : []), orderId, targets.map(line => line.id)]
    );
    // 只由仍未送達的明細推導整單狀態，部分送餐後繼續製作其他餐點。
    for (const line of targets) {
      line.status = status;
    }
    const remaining = lines.filter(line => line.status !== 'SERVED');
    const next = status === 'CANCELLED' ? 'CANCELLED' : !remaining.length ? 'SERVED' :
      remaining.every(line => line.status === 'READY') ? 'READY' : 'PREPARING';
    if (order.status !== next) {
      await connection.query('UPDATE orders SET status = ? WHERE id = ?', [next, orderId]);
    }
    const payload = {
      orderId, order_no: order.order_no, table_code: table.table_code, status: next,
      progressOnly: order.status === next, updated_at: new Date().toISOString(),
    };
    return { table, payload, restocked, lines };
  });
}
