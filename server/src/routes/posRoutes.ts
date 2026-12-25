import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import type { RowDataPacket } from 'mysql2';
import type { Server } from 'socket.io';
import { authenticate, requireRole, sessionUser, type AuthRequest } from '../middleware/auth.js';
import { notifyStaff } from '../realtime.js';
import {
  cents, lockTable, OrderError, tableRoom, transaction, unpaidStatuses, validMoney, withItems,
  type OrderRow, type TableRow,
} from '../orders.js';

interface CheckoutInput {
  sessionToken: string;
  orderIds: number[];
  expectedTotal: number;
  method: 'CASH' | 'CARD' | 'LINE_PAY';
  amountPaid: number;
}

function verifySession(table: TableRow, token: unknown) {
  if (table.session_token !== token) {
    throw new OrderError(409, '本桌已換桌次，請重新確認');
  }
}

function validateBill(orders: OrderRow[], input: CheckoutInput) {
  const ids = [...input.orderIds].sort((a, b) => a - b);
  const due = orders.reduce((sum, order) => sum + cents(order.total_amount), 0);
  if (!orders.length || orders.length !== ids.length || orders.some((order, i) => order.id !== ids[i]) ||
      due !== cents(input.expectedTotal)) {
    throw new OrderError(409, '帳單已變更，請重新核對訂單及金額');
  }
  if (orders.some((order) => order.status !== 'SERVED')) {
    throw new OrderError(409, '尚有餐點未上菜，請完成送餐後再結帳');
  }
  const paid = cents(input.amountPaid);
  if (input.method !== 'CASH' && paid !== due) {
    throw new OrderError(409, '付款金額與應付總額不符，請重新核對');
  }
  if (paid < due) {
    throw new OrderError(400, `實收現金不足（應付 NT$ ${due / 100}）`);
  }
  return { due, change: paid - due };
}

export function createPosRouter(io: Server) {
  const router = Router();
  router.use('/pos', authenticate, requireRole('CASHIER'));

  router.get('/pos/tables', async (_req, res) => {
    const tables = await transaction(async (connection) => {
      const [rows] = await connection.query<TableRow[]>(
        'SELECT id, table_code, capacity, status, session_token, updated_at FROM dining_tables ORDER BY table_code'
      );
      const [orders] = await connection.query<OrderRow[]>(
        `SELECT o.id, o.order_no, o.table_id, o.status, o.total_amount, o.note, o.created_at
         FROM orders o JOIN dining_tables t ON t.id = o.table_id AND t.session_token = o.session_token
         WHERE o.status IN (?) ORDER BY o.id`, [unpaidStatuses]
      );
      const details = await withItems(connection, orders);
      return rows.map((table) => {
        const current = details.filter((order) => order.table_id === table.id);
        return {
          ...table,
          unpaid_total: current.reduce((sum, order) => sum + cents(order.total_amount), 0) / 100,
          order_count: current.length,
          ready_order_count: current.filter((order) => order.status === 'READY').length,
          orders: current,
        };
      });
    }, 'read');
    res.json({ tables });
  });

  router.post('/pos/tables/:tableId/checkout', async (req: AuthRequest, res) => {
    const staff = req.staff!;
    const tableId = Number(req.params.tableId);
    const input = (req.body ?? {}) as CheckoutInput;
    if (!Number.isSafeInteger(tableId) || tableId <= 0 || typeof input.sessionToken !== 'string' ||
        !Array.isArray(input.orderIds) || !input.orderIds.length ||
        !input.orderIds.every((id) => Number.isSafeInteger(id) && id > 0) ||
        !['CASH', 'CARD', 'LINE_PAY'].includes(input.method) ||
        !validMoney(input.expectedTotal) || !validMoney(input.amountPaid)) {
      throw new OrderError(400, '請提供完整帳單、付款方式及有效金額');
    }

    const { table, orders, receipt } = await transaction(async (connection) => {
      const table = await lockTable(connection, tableId);
      const cashier = await sessionUser(staff.id, staff.user.id, 'CASHIER', connection);
      if (!cashier) {
        throw new OrderError(401, '收銀員已登出或登入已失效，請重新登入');
      }
      verifySession(table, input.sessionToken);
      if (table.status !== 'OCCUPIED') {
        throw new OrderError(409, '桌況已變更或帳單已結清，請重新確認');
      }

      // 鎖定整桌所有未付款單，不能只選已上菜的部分。
      const [orders] = await connection.query<OrderRow[]>(
        `SELECT id, order_no, status, total_amount FROM orders
         WHERE table_id = ? AND session_token = ? AND status IN (?)
         ORDER BY id FOR UPDATE`, [table.id, table.session_token, unpaidStatuses]
      );
      const { due, change } = validateBill(orders, input);
      const ids = orders.map((order) => order.id);
      await connection.query("UPDATE orders SET status = 'PAID' WHERE id IN (?)", [ids]);

      // 每單入帳一次，整桌的找零只記在第一筆，明細保留已送達的製餐狀態。
      const payments = orders.map((order, i) => {
        const extra = i === 0 ? change : 0;
        return [order.id, cashier.id, input.method, order.total_amount, (cents(order.total_amount) + extra) / 100, extra / 100];
      });
      await connection.query(
        'INSERT INTO payments (order_id, cashier_id, method, amount_due, amount_paid, change_given) VALUES ?',
        [payments]
      );
      await connection.query("UPDATE dining_tables SET status = 'NEEDS_CLEANING' WHERE id = ?", [table.id]);
      const receipt = {
        items: (await withItems(connection, orders)).flatMap(order => order.items),
        tableCode: table.table_code,
        cashier: { id: cashier.id, username: cashier.username, displayName: cashier.displayName },
        orderCount: orders.length,
        method: input.method,
        totalDue: due / 100,
        amountPaid: input.amountPaid,
        changeGiven: change / 100,
        paidAt: new Date().toISOString(),
      };
      return { table, orders, receipt };
    });

    for (const order of orders) {
      io.to(tableRoom(table.id, table.session_token)).emit('order_status_updated', {
        orderId: order.id,
        order_no: order.order_no,
        table_code: table.table_code,
        status: 'PAID',
        updated_at: receipt.paidAt,
      });
    }
    void notifyStaff(io, ['pos'], 'table_updated', { tableId, tableCode: table.table_code, status: 'NEEDS_CLEANING' });
    void notifyStaff(io, ['reports'], 'report_updated', null);
    res.json({ message: `${table.table_code} 桌結帳完成！`, receipt });
  });

  router.post('/pos/tables/:tableId/clear', async (req, res) => {
    const tableId = Number(req.params.tableId);
    if (!Number.isSafeInteger(tableId) || tableId <= 0 || typeof req.body?.sessionToken !== 'string') {
      throw new OrderError(400, '請提供正確的桌位與桌次');
    }

    const { table, newToken } = await transaction(async (connection) => {
      const table = await lockTable(connection, tableId);
      verifySession(table, req.body.sessionToken);
      if (table.status === 'AVAILABLE') {
        throw new OrderError(409, '此桌已完成清桌');
      }
      const [unpaidRows] = await connection.query<RowDataPacket[]>(
        `SELECT 1 FROM orders
         WHERE table_id = ? AND session_token = ? AND status IN (?) LIMIT 1`,
        [table.id, table.session_token, unpaidStatuses]
      );
      if (unpaidRows.length > 0) {
        throw new OrderError(409, '此桌尚有未結帳訂單，請先完成結帳再清桌');
      }

      const newToken = `tk-${table.table_code.toLowerCase()}-${randomBytes(12).toString('hex')}`;
      await connection.query(
        "UPDATE dining_tables SET status = 'AVAILABLE', session_token = ? WHERE id = ?",
        [newToken, table.id]
      );
      return { table, newToken };
    });

    void notifyStaff(io, ['pos'], 'table_updated', { tableId, tableCode: table.table_code, status: 'AVAILABLE' });
    const room = tableRoom(table.id, table.session_token);
    io.to(room).emit('session_reset', {
      tableCode: table.table_code,
      message: '本桌已清桌，感謝您的光臨！如需再次點餐請重新掃描桌上 QR Code。',
    });
    io.in(room).disconnectSockets(true);
    res.json({
      message: `${table.table_code} 桌已清桌完成並重置 QR Code`,
      tableCode: table.table_code,
      newSessionToken: newToken,
    });
  });

  return router;
}
