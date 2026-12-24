import crypto from 'crypto';
import { Router } from 'express';
import type { RowDataPacket } from 'mysql2';
import type { Server } from 'socket.io';
import { pool } from '../db.js'; // 若你的 tsconfig 是 CommonJS，請改成 '../db'

interface TableRow extends RowDataPacket {
  id: number;
  table_code: string;
  capacity: number;
  status: 'AVAILABLE' | 'OCCUPIED' | 'NEEDS_CLEANING';
  session_token: string;
  updated_at: string;
}

interface OrderRow extends RowDataPacket {
  id: number;
  order_no: string;
  table_id: number;
  session_token: string;
  status: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'PAID' | 'CANCELLED';
  total_amount: string;
  note: string | null;
  created_at: string;
}

export function createPosRouter(io: Server) {
  const router = Router();

  // 1. 取得所有桌位狀態與該桌當前 session 的未結帳訂單（批次查詢避開 N+1）
  router.get('/pos/tables', async (_req, res) => {
    try {
      const [tables] = await pool.query<TableRow[]>(
        `SELECT id, table_code, capacity, status, session_token, updated_at
         FROM dining_tables
         ORDER BY table_code ASC`
      );

      const [unpaidOrders] = await pool.query<OrderRow[]>(
        `SELECT id, order_no, table_id, session_token, status, total_amount, note, created_at
         FROM orders
         WHERE status IN ('PENDING', 'PREPARING', 'READY', 'SERVED')
         ORDER BY created_at ASC`
      );

      const itemsByOrderId = new Map<number, RowDataPacket[]>();
      if (unpaidOrders.length > 0) {
        const orderIds = unpaidOrders.map((o) => o.id);
        const [allItems] = await pool.query<RowDataPacket[]>(
          `SELECT id, order_id, item_name_snapshot, unit_price_snapshot, quantity, options_json, status
           FROM order_items
           WHERE order_id IN (?)
           ORDER BY id ASC`,
          [orderIds]
        );
        for (const item of allItems) {
          const list = itemsByOrderId.get(item.order_id) || [];
          list.push(item);
          itemsByOrderId.set(item.order_id, list);
        }
      }

      const result = tables.map((table) => {
        const currentOrders = unpaidOrders
          .filter((o) => o.table_id === table.id && o.session_token === table.session_token)
          .map((o) => ({
            ...o,
            total_amount: Number(o.total_amount),
            items: itemsByOrderId.get(o.id) || [],
          }));

        const unpaidTotal = currentOrders.reduce((sum, o) => sum + o.total_amount, 0);
        const readyOrderCount = currentOrders.filter((o) => o.status === 'READY').length;

        return {
          id: table.id,
          table_code: table.table_code,
          capacity: table.capacity,
          status: table.status,
          session_token: table.session_token,
          updated_at: table.updated_at,
          unpaid_total: Number(unpaidTotal.toFixed(2)),
          order_count: currentOrders.length,
          ready_order_count: readyOrderCount,
          orders: currentOrders,
        };
      });

      res.json({ tables: result });
    } catch (error) {
      console.error('Failed to fetch POS tables:', error);
      res.status(500).json({ message: '無法取得桌位狀態' });
    }
  });

  // 2. 同桌合併結帳（支援 CASH / CARD / LINE_PAY 與現金找零計算）
  router.post('/pos/tables/:tableId/checkout', async (req, res) => {
    const tableId = Number(req.params.tableId);
    const { method, amountPaid } = req.body as {
      method?: 'CASH' | 'CARD' | 'LINE_PAY';
      amountPaid?: number;
    };

    if (!Number.isInteger(tableId) || !method || !['CASH', 'CARD', 'LINE_PAY'].includes(method)) {
      res.status(400).json({ message: '無效的桌位或付款方式' });
      return;
    }

    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      // (1) 鎖定桌位
      const [tables] = await connection.query<TableRow[]>(
        'SELECT id, table_code, status, session_token FROM dining_tables WHERE id = ? FOR UPDATE',
        [tableId]
      );

      if (tables.length === 0) {
        await connection.rollback();
        res.status(404).json({ message: '找不到該桌位' });
        return;
      }

      const table = tables[0];

      // (2) 鎖定該桌本次 session 所有未結帳訂單
      const [orders] = await connection.query<OrderRow[]>(
        `SELECT id, order_no, status, total_amount
         FROM orders
         WHERE table_id = ?
           AND session_token = ?
           AND status IN ('PENDING', 'PREPARING', 'READY', 'SERVED')
         ORDER BY id ASC
         FOR UPDATE`,
        [table.id, table.session_token]
      );

      if (orders.length === 0) {
        await connection.rollback();
        res.status(400).json({ message: '此桌目前沒有待結帳的訂單' });
        return;
      }

      // (3) 計算合併應付金額與找零
      const totalDue = Number(
        orders.reduce((sum, o) => sum + Number(o.total_amount), 0).toFixed(2)
      );

      let finalAmountPaid = totalDue;
      let changeGiven = 0;

      if (method === 'CASH') {
        const parsedPaid = Number(amountPaid);
        if (!Number.isFinite(parsedPaid) || parsedPaid < totalDue) {
          await connection.rollback();
          res.status(400).json({
            message: `實收現金不足（應付 NT$ ${totalDue}）`,
          });
          return;
        }
        finalAmountPaid = Number(parsedPaid.toFixed(2));
        changeGiven = Number((finalAmountPaid - totalDue).toFixed(2));
      }

      // (4) 更新所有訂單為 PAID，並寫入結帳紀錄
      const orderIds = orders.map((o) => o.id);
      await connection.query(
        `UPDATE orders SET status = 'PAID' WHERE id IN (?)`,
        [orderIds]
      );

      // 依各訂單寫入 payments：找零與多收金額記於第一筆，確保 SUM(amount_paid - change_given) = SUM(amount_due)
      for (let i = 0; i < orders.length; i++) {
        const orderAmount = Number(orders[i].total_amount);
        const rowPaid = i === 0 ? Number((orderAmount + changeGiven).toFixed(2)) : orderAmount;
        const rowChange = i === 0 ? changeGiven : 0;

        await connection.query(
          `INSERT INTO payments (order_id, cashier_id, method, amount_due, amount_paid, change_given)
           VALUES (?, NULL, ?, ?, ?, ?)`,
          [orders[i].id, method, orderAmount, rowPaid, rowChange]
        );
      }

      // (5) 桌位狀態改為待清潔
      await connection.query(
        `UPDATE dining_tables SET status = 'NEEDS_CLEANING' WHERE id = ?`,
        [table.id]
      );

      await connection.commit();

      // (6) 即時廣播給 POS、廚房與該桌顧客
      for (const order of orders) {
        const statusPayload = {
          orderId: order.id,
          order_no: order.order_no,
          table_code: table.table_code,
          status: 'PAID',
          updated_at: new Date().toISOString(),
        };
        io.to('kitchen').emit('order_status_updated', statusPayload);
        io.to(`table:${table.table_code}`).emit('order_status_updated', statusPayload);
      }

      io.to('pos').emit('table_updated', {
        tableId: table.id,
        tableCode: table.table_code,
        status: 'NEEDS_CLEANING',
      });

      res.json({
        message: `${table.table_code} 桌結帳完成！`,
        receipt: {
          tableCode: table.table_code,
          orderCount: orders.length,
          method,
          totalDue,
          amountPaid: finalAmountPaid,
          changeGiven,
          paidAt: new Date().toISOString(),
        },
      });
    } catch (error) {
      await connection.rollback();
      console.error('Checkout failed:', error);
      res.status(500).json({ message: '結帳失敗，請稍後再試' });
    } finally {
      connection.release();
    }
  });

  // 3. 清桌並重置 QR Code Session Token
  router.post('/pos/tables/:tableId/clear', async (req, res) => {
    const tableId = Number(req.params.tableId);

    if (!Number.isInteger(tableId)) {
      res.status(400).json({ message: '無效的桌位編號' });
      return;
    }

    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [tables] = await connection.query<TableRow[]>(
        'SELECT id, table_code, status, session_token FROM dining_tables WHERE id = ? FOR UPDATE',
        [tableId]
      );

      if (tables.length === 0) {
        await connection.rollback();
        res.status(404).json({ message: '找不到該桌位' });
        return;
      }

      const table = tables[0];

      // 確認該桌沒有尚未結帳的訂單，避免誤清桌導致漏收款
      const [unpaidRows] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt
         FROM orders
         WHERE table_id = ?
           AND session_token = ?
           AND status IN ('PENDING', 'PREPARING', 'READY', 'SERVED')`,
        [table.id, table.session_token]
      );

      if (Number(unpaidRows[0].cnt) > 0) {
        await connection.rollback();
        res.status(409).json({ message: '此桌尚有未結帳訂單，請先完成結帳再清桌' });
        return;
      }

      // 產生全新防偽 Session Token，讓舊 QR Code 立即失效
      const newToken = `tk-${table.table_code.toLowerCase()}-${crypto.randomBytes(6).toString('hex')}`;

      await connection.query(
        `UPDATE dining_tables
         SET status = 'AVAILABLE', session_token = ?
         WHERE id = ?`,
        [newToken, table.id]
      );

      await connection.commit();

      // 通知 POS 刷新桌位圖，並通知留在舊點餐頁的顧客本桌已重置
      io.to('pos').emit('table_updated', {
        tableId: table.id,
        tableCode: table.table_code,
        status: 'AVAILABLE',
        sessionToken: newToken,
      });

      io.to(`table:${table.table_code}`).emit('session_reset', {
        tableCode: table.table_code,
        message: '本桌已完成結帳與清桌，感謝您的光臨！如需再次點餐請重新掃描桌上 QR Code。',
      });

      res.json({
        message: `${table.table_code} 桌已清桌完成並重置 QR Code`,
        tableCode: table.table_code,
        newSessionToken: newToken,
      });
    } catch (error) {
      await connection.rollback();
      console.error('Clear table failed:', error);
      res.status(500).json({ message: '清桌失敗，請稍後再試' });
    } finally {
      connection.release();
    }
  });

  return router;
}