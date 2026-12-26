import { randomBytes } from 'node:crypto';
import { Router, type Response } from 'express';
import type { RowDataPacket } from 'mysql2';
import type { Server } from 'socket.io';
import { authenticate, requireRole, type AuthRequest } from '../middleware/auth.js';
import { closeRequests, notifyTable, setGuests, updateRequest, verifyCashier, verifySession } from '../service.js';
import { notifyStaff } from '../realtime.js';
import { transfer } from '../transfer.js';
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
        `SELECT t.id, t.table_code, t.capacity, t.status, t.session_token, t.updated_at, v.guest_count, v.opened_at
         FROM dining_tables t LEFT JOIN dining_visits v ON v.table_id = t.id AND v.session_token = t.session_token
         ORDER BY t.table_code`
      );
      const [orders] = await connection.query<OrderRow[]>(
        `SELECT o.id, o.order_no, o.table_id, o.status, o.total_amount, o.note, o.guest_label, o.created_at
         FROM orders o JOIN dining_tables t ON t.id = o.table_id AND t.session_token = o.session_token
         WHERE o.status IN (?) ORDER BY o.id`, [unpaidStatuses]
      );
      const details = await withItems(connection, orders);
      const [requests] = await connection.query<RowDataPacket[]>(
        `SELECT r.id, r.table_id, r.kind, r.note, r.status, r.created_at, r.accepted_at, u.display_name AS accepted_by_name
         FROM service_requests r JOIN dining_tables t ON r.table_id = t.id AND r.session_token = t.session_token
         LEFT JOIN users u ON u.id = r.accepted_by WHERE r.status IN ('PENDING','ACCEPTED') ORDER BY r.id`
      );
      return rows.map((table) => {
        const current = details.filter((order) => order.table_id === table.id);
        return {
          ...table,
          requests: requests.filter(request => request.table_id === table.id),
          unpaid_total: current.reduce((sum, order) => sum + cents(order.total_amount), 0) / 100,
          order_count: current.length,
          ready_order_count: current.filter(order => order.items.some(item => item.status === 'READY')).length,
          orders: current,
        };
      });
    }, 'read');
    res.json({ tables });
  });

  const visit = (opening: boolean) => async (req: AuthRequest, res: Response) => {
    const table = await setGuests(req.staff!, Number(req.params.tableId), opening, req.body ?? {});
    notifyTable(io, table);
    res.json({ message: opening ? '已開桌' : '已更新用餐人數' });
  };
  router.post('/pos/tables/:tableId/open', visit(true));
  router.patch('/pos/tables/:tableId/guests', visit(false));
  router.post('/pos/tables/:tableId/transfer', async (req: AuthRequest, res) => {
    await transfer(io, req.staff!, Number(req.params.tableId), req.body ?? {});
    res.json({ message: '桌位已更新，請出示目標桌的新點餐碼' });
  });
  router.patch('/pos/tables/:tableId/requests/:id', async (req: AuthRequest, res) => {
    const table = await updateRequest(Number(req.params.tableId), Number(req.params.id),
      req.body?.sessionToken, req.body?.status, req.staff!);
    notifyTable(io, table);
    res.json({ message: '服務進度已更新' });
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
      const cashier = await verifyCashier(connection, staff);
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
      await closeRequests(connection, table, cashier.id);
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

  router.post('/pos/tables/:tableId/clear', async (req: AuthRequest, res) => {
    const tableId = Number(req.params.tableId);
    if (!Number.isSafeInteger(tableId) || tableId <= 0 || typeof req.body?.sessionToken !== 'string') {
      throw new OrderError(400, '請提供正確的桌位與桌次');
    }

    const { table, newToken } = await transaction(async (connection) => {
      const table = await lockTable(connection, tableId);
      await verifyCashier(connection, req.staff!);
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

      await closeRequests(connection, table);
      const newToken = `tk-${table.table_code.toLowerCase()}-${randomBytes(12).toString('hex')}`;
      await connection.query(
        'UPDATE dining_visits SET closed_at = NOW() WHERE table_id = ? AND session_token = ?', [tableId, table.session_token]
      );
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
