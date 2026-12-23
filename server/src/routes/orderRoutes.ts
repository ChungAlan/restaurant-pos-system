import { Router } from 'express';
import type { RowDataPacket, ResultSetHeader } from 'mysql2';
import type { Server } from 'socket.io';
import { pool } from '../db.js'; // 若你的 tsconfig 是 CommonJS，請改成 '../db'

interface OrderItemInput {
  menuItemId: number;
  quantity: number;
  options?: Record<string, string>;
}

interface TableRow extends RowDataPacket {
  id: number;
  table_code: string;
  capacity: number;
  status: string;
  session_token: string;
}

interface MenuItemRow extends RowDataPacket {
  id: number;
  name: string;
  price: string; // MySQL DECIMAL 回傳為字串，計算時須轉 Number
  stock: number | null;
  is_available: number;
}

export function createOrderRouter(io: Server) {
  const router = Router();

  // 1. 驗證桌位 QR Code 與 Token，並回傳該桌本次用餐已送出的訂單
  router.get('/tables/:tableCode/session', async (req, res) => {
    const { tableCode } = req.params;
    const token = String(req.query.token || '');

    try {
      const [tables] = await pool.query<TableRow[]>(
        'SELECT id, table_code, capacity, status, session_token FROM dining_tables WHERE table_code = ?',
        [tableCode]
      );

      if (tables.length === 0 || tables[0].session_token !== token) {
        res.status(403).json({ message: '無效的桌位 QR Code 或此桌已結帳重置，請重新掃描' });
        return;
      }

      const table = tables[0];

      // 查詢此桌當前 session 的所有歷史訂單
      const [orders] = await pool.query<RowDataPacket[]>(
        `SELECT id, order_no, status, total_amount, note, created_at
         FROM orders
         WHERE table_id = ? AND session_token = ? AND status != 'CANCELLED'
         ORDER BY created_at DESC`,
        [table.id, token]
      );

      const ordersWithItems = await Promise.all(
        orders.map(async (order) => {
          const [items] = await pool.query<RowDataPacket[]>(
            `SELECT id, item_name_snapshot, unit_price_snapshot, quantity, options_json, status
             FROM order_items
             WHERE order_id = ?`,
            [order.id]
          );
          return { ...order, total_amount: Number(order.total_amount), items };
        })
      );

      res.json({
        table: {
          id: table.id,
          tableCode: table.table_code,
          capacity: table.capacity,
          status: table.status,
        },
        orders: ordersWithItems,
      });
    } catch (error) {
      console.error('Table session validation failed:', error);
      res.status(500).json({ message: '伺服器錯誤，無法驗證桌位' });
    }
  });

  // 2. 顧客送出訂單（含 Transaction 與庫存防超賣悲觀鎖）
  router.post('/orders', async (req, res) => {
    const { tableCode, sessionToken, items, note } = req.body as {
      tableCode?: string;
      sessionToken?: string;
      items?: OrderItemInput[];
      note?: string;
    };

    if (!tableCode || !sessionToken || !Array.isArray(items) || items.length === 0) {
      res.status(400).json({ message: '訂單資料不完整，請至少選擇一項餐點' });
      return;
    }

    // 檢查數量合法性並合併重複的 menuItemId（若無客製選項衝突則驗證總扣減量）
    for (const item of items) {
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        res.status(400).json({ message: '餐點數量必須為正整數' });
        return;
      }
    }

    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      // (1) 驗證桌位與 Token
      const [tables] = await connection.query<TableRow[]>(
        'SELECT id, table_code, session_token FROM dining_tables WHERE table_code = ? FOR UPDATE',
        [tableCode]
      );

      if (tables.length === 0 || tables[0].session_token !== sessionToken) {
        await connection.rollback();
        res.status(403).json({ message: '桌位驗證失敗，請重新掃描桌上 QR Code' });
        return;
      }

      const table = tables[0];

      // (2) 依 ID 排序鎖定餐點資料（ORDER BY id ASC 可避免併發死鎖）
      const uniqueIds = [...new Set(items.map((i) => i.menuItemId))].sort((a, b) => a - b);
      const [menuRows] = await connection.query<MenuItemRow[]>(
        `SELECT id, name, price, stock, is_available
         FROM menu_items
         WHERE id IN (?)
         ORDER BY id ASC
         FOR UPDATE`,
        [uniqueIds]
      );

      const menuMap = new Map<number, MenuItemRow>(menuRows.map((row) => [row.id, row]));

      // 統計每個品項本次要扣減的總數
      const qtyByItem = new Map<number, number>();
      for (const item of items) {
        qtyByItem.set(item.menuItemId, (qtyByItem.get(item.menuItemId) || 0) + item.quantity);
      }

      // (3) 檢核上下架狀態與庫存，並由後端計算精準總金額
      let totalAmount = 0;
      const orderItemsToInsert: Array<{
        menuItemId: number;
        name: string;
        price: number;
        quantity: number;
        options: Record<string, string> | null;
      }> = [];

      for (const [menuItemId, totalQty] of qtyByItem.entries()) {
        const dbItem = menuMap.get(menuItemId);
        if (!dbItem || dbItem.is_available !== 1) {
          await connection.rollback();
          res.status(400).json({ message: `餐點已下架或不存在 (ID: ${menuItemId})` });
          return;
        }
        if (dbItem.stock !== null && dbItem.stock < totalQty) {
          await connection.rollback();
          res.status(409).json({
            message: `「${dbItem.name}」庫存不足（目前剩餘 ${dbItem.stock} 份）`,
          });
          return;
        }
      }

      for (const item of items) {
        const dbItem = menuMap.get(item.menuItemId)!;
        const unitPrice = Number(dbItem.price);
        totalAmount += unitPrice * item.quantity;

        orderItemsToInsert.push({
          menuItemId: dbItem.id,
          name: dbItem.name,
          price: unitPrice,
          quantity: item.quantity,
          options: item.options || null,
        });
      }

      // (4) 扣減限量品項庫存
      for (const [menuItemId, totalQty] of qtyByItem.entries()) {
        const dbItem = menuMap.get(menuItemId)!;
        if (dbItem.stock !== null) {
          await connection.query(
            'UPDATE menu_items SET stock = stock - ? WHERE id = ?',
            [totalQty, menuItemId]
          );
        }
      }

      // (5) 寫入 orders 主檔
      const orderNo = `ORD-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
      const [orderResult] = await connection.query<ResultSetHeader>(
        `INSERT INTO orders (order_no, table_id, session_token, status, total_amount, note)
         VALUES (?, ?, ?, 'PENDING', ?, ?)`,
        [orderNo, table.id, sessionToken, totalAmount, note?.trim() || null]
      );

      const orderId = orderResult.insertId;

      // (6) 寫入 order_items 明細（含名稱與單價快照）
      for (const row of orderItemsToInsert) {
        await connection.query(
          `INSERT INTO order_items
           (order_id, menu_item_id, item_name_snapshot, unit_price_snapshot, quantity, options_json, status)
           VALUES (?, ?, ?, ?, ?, ?, 'PENDING')`,
          [
            orderId,
            row.menuItemId,
            row.name,
            row.price,
            row.quantity,
            row.options ? JSON.stringify(row.options) : null,
          ]
        );
      }

      // (7) 將桌位狀態更新為用餐中
      await connection.query(
        `UPDATE dining_tables SET status = 'OCCUPIED' WHERE id = ?`,
        [table.id]
      );

      await connection.commit();

      const createdOrderPayload = {
        id: orderId,
        order_no: orderNo,
        table_id: table.id,
        table_code: table.table_code,
        status: 'PENDING',
        total_amount: totalAmount,
        note: note?.trim() || null,
        created_at: new Date().toISOString(),
        items: orderItemsToInsert.map((i) => ({
          item_name_snapshot: i.name,
          unit_price_snapshot: i.price,
          quantity: i.quantity,
          options_json: i.options,
          status: 'PENDING',
        })),
      };

      // (8) 交易確定寫入後，推播給廚房 KDS、外場 POS 與同桌其他顧客
      io.to('kitchen').emit('new_order', createdOrderPayload);
      io.to('pos').emit('new_order', createdOrderPayload);
      io.to(`table:${table.table_code}`).emit('order_created', createdOrderPayload);

      res.status(201).json({
        message: '點餐成功，已送至廚房！',
        order: createdOrderPayload,
      });
    } catch (error) {
      await connection.rollback();
      console.error('Create order failed:', error);
      res.status(500).json({ message: '送單失敗，請稍後再試' });
    } finally {
      connection.release();
    }
  });

  return router;
}