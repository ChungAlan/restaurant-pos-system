import { createHash, randomBytes } from 'node:crypto';
import { Router } from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Server } from 'socket.io';
import { authenticate, requireRole, type AuthRequest } from '../middleware/auth.js';
import { notifyStaff } from '../realtime.js';
import { readGroups, selectedChoices } from '../modifiers.js';
import {
  cents, lockTable, maxAmountCents, OrderError, tableRoom, transaction, unpaidStatuses, validMoney, withItems,
  type OrderRow, type OrderStatus, type TableRow,
} from '../orders.js';

interface OrderItemInput {
  menuItemId: number;
  quantity: number;
  expectedUnitPrice: number;
  choiceIds?: string[];
  note?: string;
}

interface OrderInput {
  tableCode: string;
  sessionToken: string;
  requestId: string;
  items: OrderItemInput[];
  note?: string;
}

interface MenuItemRow extends RowDataPacket {
  id: number;
  name: string;
  price: string;
  stock: number | null;
  is_available: number;
}

const transitions: Record<OrderStatus, OrderStatus[]> = {
  PENDING: ['PREPARING', 'CANCELLED'],
  PREPARING: ['READY', 'CANCELLED'],
  READY: ['SERVED'],
  SERVED: [],
  PAID: [],
  CANCELLED: [],
};

function validateOrder(input: OrderInput) {
  const { tableCode, sessionToken, requestId, items, note } = input;
  if (typeof tableCode !== 'string' || !tableCode || typeof sessionToken !== 'string' || !sessionToken ||
      typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(requestId) ||
      !Array.isArray(items) || !items.length ||
      (note !== undefined && (typeof note !== 'string' || note.trim().length > 255))) {
    throw new OrderError(400, '訂單資料不完整或備註超過 255 字');
  }

  const quantities = new Map<number, number>();
  for (const item of items) {
    if (!item || !Number.isSafeInteger(item.menuItemId) || item.menuItemId <= 0 ||
        !Number.isSafeInteger(item.quantity) || item.quantity <= 0 ||
        !validMoney(item.expectedUnitPrice)) {
      throw new OrderError(400, '請確認品項、數量及單價');
    }
    const ids = item.choiceIds;
    if ('options' in item || (ids !== undefined && (!Array.isArray(ids) || ids.length > 288 ||
        new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !id || id.length > 64))) ||
        (item.note !== undefined && (typeof item.note !== 'string' || item.note.length > 255))) {
      throw new OrderError(400, '餐點選項格式錯誤、重複或單品備註超過 255 字');
    }
    const quantity = (quantities.get(item.menuItemId) ?? 0) + item.quantity;
    if (quantity > 2_147_483_647) {
      throw new OrderError(400, '餐點數量超過上限');
    }
    quantities.set(item.menuItemId, quantity);
  }

  const details = items.map((item) => [
    item.menuItemId, item.quantity, item.expectedUnitPrice, [...(item.choiceIds ?? [])].sort(),
    // 沒有單品備註的舊訂單仍可用原本的識別碼重試。
    ...(item.note?.trim() ? [item.note.trim()] : []),
  ]);
  const hash = createHash('sha256').update(JSON.stringify([note?.trim() || '', details])).digest('hex');
  return { quantities, hash };
}

async function readOrder(connection: PoolConnection, id: number, tableCode: string) {
  const [rows] = await connection.query<OrderRow[]>(
    'SELECT id, order_no, table_id, status, total_amount, note, created_at FROM orders WHERE id = ?', [id]
  );
  const [order] = await withItems(connection, rows);
  if (!order) {
    throw new Error('找不到已寫入的訂單');
  }
  return { ...order, table_code: tableCode };
}

async function createOrder(input: OrderInput) {
  const { quantities, hash } = validateOrder(input);
  const { tableCode, sessionToken, requestId, items, note } = input;
  return transaction(async (connection) => {
    const table = await lockTable(connection, tableCode);
    if (table.session_token !== sessionToken) {
      throw new OrderError(403, '桌位驗證失敗，請重新掃描桌上 QR Code');
    }

    // 回應遺失後的重試要先找原單，即使庫存已售罄、已取消或剛結帳。
    const [existing] = await connection.query<RowDataPacket[]>(
      'SELECT id, request_hash FROM orders WHERE table_id = ? AND session_token = ? AND request_id = ?',
      [table.id, sessionToken, requestId]
    );
    const [previous] = existing;
    if (previous) {
      if (previous.request_hash !== hash) {
        throw new OrderError(409, '這次送單的內容與原訂單不同，請先核對已點紀錄');
      }
      return { created: false, order: await readOrder(connection, previous.id, table.table_code) };
    }
    if (table.status === 'NEEDS_CLEANING') {
      throw new OrderError(409, '本桌已結帳，無法繼續加點');
    }

    // 合併後的帳單也必須能用一次付款結清。持有桌鎖期間，同桌不能加點或結帳。
    const [balances] = await connection.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(total_amount), 0) AS due FROM orders
       WHERE table_id = ? AND session_token = ? AND status IN (?)`,
      [table.id, sessionToken, unpaidStatuses]
    );
    const balance = cents(balances[0]?.due ?? 0);
    const ids = [...quantities.keys()].sort((a, b) => a - b);
    const [menuRows] = await connection.query<MenuItemRow[]>(
      `SELECT id, name, price, stock, is_available FROM menu_items
       WHERE id IN (?) ORDER BY id FOR UPDATE`, [ids]
    );
    const menu = new Map(menuRows.map((row) => [row.id, row]));
    const catalog = await readGroups(connection, ids, 'order');
    let total = 0;
    const lines = items.map((item) => {
      const row = menu.get(item.menuItemId);
      if (!row || row.is_available !== 1) {
        throw new OrderError(409, '餐點已停售，請重新確認購物車');
      }
      const choices = selectedChoices(catalog, row.id, item.choiceIds ?? []);
      const unit = choices.reduce((amount, choice) => amount + cents(choice.price), cents(row.price));
      if (unit !== cents(item.expectedUnitPrice)) {
        throw new OrderError(409, `「${row.name}」已調價，請重新確認購物車`);
      }
      total += unit * item.quantity;
      if (total + balance > maxAmountCents) {
        throw new OrderError(400, '整桌應付金額超過上限');
      }
      return [row.id, row.name, row.price, unit / 100, item.quantity, row.stock !== null,
        choices.length ? JSON.stringify(choices) : null, item.note?.trim() || null];
    });

    for (const row of menuRows) {
      const qty = quantities.get(row.id) ?? 0;
      if (row.stock === null) {
        continue;
      }
      if (row.stock < qty) {
        throw new OrderError(409, `「${row.name}」庫存不足（剩餘 ${row.stock} 份）`);
      }
      await connection.query('UPDATE menu_items SET stock = stock - ? WHERE id = ?', [qty, row.id]);
    }

    const [insert] = await connection.query<ResultSetHeader>(
      `INSERT INTO orders (order_no, table_id, session_token, request_id, request_hash, total_amount, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [`ORD-${randomBytes(10).toString('hex')}`, table.id, sessionToken, requestId, hash,
        total / 100, note?.trim() || null]
    );
    await connection.query(
      `INSERT INTO order_items (order_id, menu_item_id, item_name_snapshot, base_price_snapshot,
        unit_price_snapshot, quantity, stock_deducted, options_json, item_note) VALUES ?`,
      [lines.map((line) => [insert.insertId, ...line])]
    );
    await connection.query("UPDATE dining_tables SET status = 'OCCUPIED' WHERE id = ?", [table.id]);
    return { created: true, order: await readOrder(connection, insert.insertId, table.table_code) };
  });
}

// 只有未開工的單才釋放庫存。舊版沒有扣庫存標記，依目前是否限量判斷。
async function restoreStock(connection: PoolConnection, orderId: number) {
  const [items] = await connection.query<RowDataPacket[]>(
    `SELECT menu_item_id, SUM(quantity) AS qty FROM order_items
     WHERE order_id = ? AND (stock_deducted = 1 OR stock_deducted IS NULL)
     GROUP BY menu_item_id ORDER BY menu_item_id`, [orderId]
  );
  for (const item of items) {
    await connection.query(
      'UPDATE menu_items SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL',
      [item.qty, item.menu_item_id]
    );
  }
}

export function createOrderRouter(io: Server) {
  const router = Router();

  router.get('/tables/:tableCode/session', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const { tableCode } = req.params;
    const token = req.get('X-Table-Session') ?? req.query.token;
    const session = await transaction(async (connection) => {
      const [tables] = await connection.query<TableRow[]>(
        'SELECT id, table_code, capacity, status, session_token FROM dining_tables WHERE table_code = ?',
        [tableCode]
      );
      const [table] = tables;
      if (!table || table.session_token !== token) {
        throw new OrderError(403, '本桌已重置或 QR Code 無效，請重新掃描');
      }
      const [orders] = await connection.query<OrderRow[]>(
        `SELECT id, order_no, table_id, status, total_amount, note, created_at FROM orders
         WHERE table_id = ? AND session_token = ? ORDER BY id DESC`, [table.id, token]
      );
      return {
        table: { id: table.id, tableCode: table.table_code, capacity: table.capacity, status: table.status },
        orders: await withItems(connection, orders),
      };
    }, 'read');
    res.json(session);
  });

  router.post('/orders', async (req, res) => {
    const input = (req.body ?? {}) as OrderInput;
    const { order, created } = await createOrder(input);
    if (created) {
      void notifyStaff(io, ['kitchen', 'pos'], 'new_order', order);
      io.to(tableRoom(order.table_id, input.sessionToken)).emit('order_created', order);
      io.emit('menu_updated');
    }
    res.status(created ? 201 : 200).json({
      message: created ? '點餐成功，已送至廚房！' : '已確認原訂單，沒有重複送單',
      order,
    });
  });

  router.get('/orders/active', authenticate, requireRole('KITCHEN'), async (_req, res) => {
    const orders = await transaction(async (connection) => {
      const [rows] = await connection.query<OrderRow[]>(
        `SELECT o.id, o.order_no, o.table_id, t.table_code, o.status, o.total_amount, o.note, o.created_at
         FROM orders o JOIN dining_tables t ON o.table_id = t.id AND o.session_token = t.session_token
         WHERE o.status IN ('PENDING', 'PREPARING', 'READY') ORDER BY o.created_at, o.id`
      );
      return withItems(connection, rows);
    }, 'read');
    res.json({ orders });
  });

  router.patch('/orders/:id/status', authenticate, requireRole('KITCHEN', 'CASHIER'), async (req: AuthRequest, res) => {
    const orderId = Number(req.params.id);
    const { status, expectedStatus } = (req.body ?? {}) as {
      status: OrderStatus;
      expectedStatus?: OrderStatus;
    };
    if (!Number.isSafeInteger(orderId) || orderId <= 0 || typeof status !== 'string' ||
        !Object.hasOwn(transitions, status) || (status === 'CANCELLED' && !expectedStatus)) {
      throw new OrderError(400, '訂單編號或狀態無效，取消時請提供原狀態');
    }

    const allowed = req.staff!.user.role === 'KITCHEN'
      ? status === 'PREPARING' || status === 'READY'
      : status === 'SERVED' || status === 'CANCELLED';
    if (!allowed) {
      throw new OrderError(403, '此職務無權執行這項訂單操作');
    }

    const { table, payload, restocked } = await transaction(async (connection) => {
      // 只讀桌號，不在鎖桌前取得訂單鎖，避免與結帳交錯時反向鎖定。
      const [lookup] = await connection.query<RowDataPacket[]>(
        'SELECT table_id FROM orders WHERE id = ?', [orderId]
      );
      const [found] = lookup;
      if (!found) {
        throw new OrderError(404, '找不到該筆訂單');
      }
      const table = await lockTable(connection, found.table_id);
      const [rows] = await connection.query<OrderRow[]>(
        `SELECT order_no, status FROM orders
         WHERE id = ? AND table_id = ? AND session_token = ? FOR UPDATE`,
        [orderId, table.id, table.session_token]
      );
      const [order] = rows;
      if (!order || table.status !== 'OCCUPIED' ||
          (expectedStatus !== undefined && expectedStatus !== order.status) ||
          !transitions[order.status].includes(status)) {
        throw new OrderError(409, '訂單狀態已改變或無法執行此操作，請確認最新進度');
      }
      const restocked = status === 'CANCELLED' && order.status === 'PENDING';
      if (restocked) {
        await restoreStock(connection, orderId);
      }
      await connection.query('UPDATE orders SET status = ? WHERE id = ?', [status, orderId]);
      await connection.query('UPDATE order_items SET status = ? WHERE order_id = ?', [status, orderId]);
      const payload = {
        orderId,
        order_no: order.order_no,
        table_code: table.table_code,
        status,
        updated_at: new Date().toISOString(),
      };
      return { table, payload, restocked };
    });

    void notifyStaff(io, ['kitchen', 'pos'], 'order_status_updated', payload);
    io.to(tableRoom(table.id, table.session_token)).emit('order_status_updated', payload);
    if (restocked) {
      io.emit('menu_updated');
    }
    res.json({ message: '狀態更新成功', ...payload });
  });

  return router;
}
