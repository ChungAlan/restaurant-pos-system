import { randomBytes } from 'node:crypto';
import { Router, type Response } from 'express';
import type { RowDataPacket } from 'mysql2';
import type { Server } from 'socket.io';
import { authenticate, requireRole, type AuthRequest } from '../middleware/auth.js';
import { closeRequests, notifyTable, setGuests, updateRequest, verifyCashier, verifySession } from '../service.js';
import { notifyFinance, notifyStaff } from '../realtime.js';
import { priceBill, recordReceipt, registerFinance, type TenderInput } from '../finance.js';
import { transfer } from '../transfer.js';
import {
  cents, lockTable, OrderError, parseId, tableRoom, transaction, unpaidStatuses, validMoney, withItems,
  type OrderRow, type TableRow,
} from '../orders.js';

interface CheckoutInput extends TenderInput {
  sessionToken: string;
  orderIds: number[];
  expectedTotal: number;
}

/**
 * 比對前端所見的訂單與金額，再檢查送餐進度及實收。
 * @param orders 鎖定後的全桌未結訂單
 * @param input 收銀員確認的帳單與付款資料
 */
function validateBill(orders: OrderRow[], input: CheckoutInput) {
  // 按編號排序的前端帳單範圍。
  const ids = [...input.orderIds].sort(/* 與後端固定的訂單順序對齊 */ (a, b) => a - b);
  // 伺服器依訂單重新計算的原價合計，單位為分。
  const due = orders.reduce(/* 以整數分加總各單 */ (sum, order) => sum + cents(order.total_amount), 0);
  if (!orders.length || orders.length !== ids.length || orders.some(/* 拒絕加點或取消後的過期帳單 */ (order, i) => order.id !== ids[i]) ||
      due !== cents(input.expectedTotal)) {
    throw new OrderError(409, '帳單已變更，請重新核對訂單及金額');
  }
  if (orders.some(/* 檢查是否還有未送達餐點 */ (order) => order.status !== 'SERVED')) {
    throw new OrderError(409, '尚有餐點未上菜，請完成送餐後再結帳');
  }
  return priceBill(due, input);
}

/**
 * 建立具收銀權限的外場桌務和帳務路由。
 * @param io 同步桌況、收款與清桌事件的即時服務
 */
export function createPosRouter(io: Server) {
  const router = Router(); // 需要收銀員登入的外場路由。
  router.use('/pos', authenticate, requireRole('CASHIER'));
  registerFinance(router, io);

  // 透過 res 回傳外場各桌的待辦、出餐進度與未結帳金額。
  router.get('/pos/tables', async (_req, res) => {
    // 組合所有桌子、帳單和待辦的查詢快照。
    const tables = await transaction(/* 讓訂單、桌況和服務清單保持一致 */ async (connection) => {
      // 含本次用餐人數的桌況清單。
      const [rows] = await connection.query<TableRow[]>(
        `SELECT t.id, t.table_code, t.capacity, t.status, t.session_token, t.updated_at, v.guest_count, v.opened_at
         FROM dining_tables t LEFT JOIN dining_visits v ON v.table_id = t.id AND v.session_token = t.session_token
         ORDER BY t.table_code`
      );
      // 全場待結帳的訂單。
      const [orders] = await connection.query<OrderRow[]>(
        `SELECT o.id, o.order_no, o.table_id, o.status, o.total_amount, o.note, o.guest_label, o.created_at
         FROM orders o JOIN dining_tables t ON t.id = o.table_id AND t.session_token = o.session_token
         WHERE o.status IN (?) ORDER BY o.id`, [unpaidStatuses]
      );
      const details = await withItems(connection, orders); // 批次補上品項與出餐狀態的訂單。
      // 尚待外場處理的服務呼叫。
      const [requests] = await connection.query<RowDataPacket[]>(
        `SELECT r.id, r.table_id, r.kind, r.note, r.status, r.created_at, r.accepted_at, u.display_name AS accepted_by_name
         FROM service_requests r JOIN dining_tables t ON r.table_id = t.id AND r.session_token = t.session_token
         LEFT JOIN users u ON u.id = r.accepted_by WHERE r.status IN ('PENDING','ACCEPTED') ORDER BY r.id`
      );
      return rows.map(/* 為每桌組合待辦和金額 */ (table) => {
        // 符合這桌用餐憑證的未結訂單。
        const current = details.filter(/* 從已核對憑證的訂單篩選桌子編號 */ (order) => order.table_id === table.id);
        return {
          ...table,
          requests: requests.filter(/* 挑出本桌的服務請求 */ request => request.table_id === table.id),
          unpaid_total: current.reduce(/* 計算本桌未收金額 */ (sum, order) => sum + cents(order.total_amount), 0) / 100,
          order_count: current.length,
          ready_order_count: current.filter(/* 以訂單為單位統計待送餐工作 */ order => order.items.some(/* 有一項備妥就列入待送餐 */ item => item.status === 'READY')).length,
          orders: current,
        };
      });
    }, 'read');
    res.json({ tables });
  });

  /**
   * 共用開桌和更改人數的處理流程。
   * @param opening 為真時建立桌次，否則修改既有人數
   */
  const visit = (opening: boolean) => /* 取用 req 的人數與憑證，更新後由 res 確認桌況 */ async (req: AuthRequest, res: Response) => {
    // 完成開桌或變更人數的桌次。
    const table = await setGuests(req.staff!, parseId(req.params.tableId), opening, req.body ?? {});
    notifyTable(io, table);
    res.json({ message: opening ? '已開桌' : '已更新用餐人數' });
  };
  router.post('/pos/tables/:tableId/open', visit(true));
  router.patch('/pos/tables/:tableId/guests', visit(false));
  // 依 req 的兩桌憑證和帳單執行移桌或併桌，用 res 提醒外場更換點餐碼。
  router.post('/pos/tables/:tableId/transfer', async (req: AuthRequest, res) => {
    await transfer(io, req.staff!, parseId(req.params.tableId), req.body ?? {});
    res.json({ message: '桌位已更新，請出示目標桌的新點餐碼' });
  });
  // 以 req 指定的桌次和服務編號受理或完成呼叫，再用 res 確認進度。
  router.patch('/pos/tables/:tableId/requests/:id', async (req: AuthRequest, res) => {
    // 已經受理或完成呼叫的桌次。
    const table = await updateRequest(parseId(req.params.tableId), parseId(req.params.id),
      req.body?.sessionToken, req.body?.status, req.staff!);
    notifyTable(io, table);
    res.json({ message: '服務進度已更新' });
  });

  // 核對 req 中的收銀身分、帳單和實收金額，結清整桌後用 res 回傳收據。
  router.post('/pos/tables/:tableId/checkout', async (req: AuthRequest, res) => {
    const staff = req.staff!; // 由伺服器驗證的登入身分。
    const tableId = parseId(req.params.tableId); // 本次要收款的桌子編號。
    const input = (req.body ?? {}) as CheckoutInput; // 包含預期訂單、金額與支付方式的結帳資料。
    if (typeof input.sessionToken !== 'string' ||
        !Array.isArray(input.orderIds) || !input.orderIds.length ||
        !input.orderIds.every(/* 只接受正整數訂單編號 */ (id) => Number.isSafeInteger(id) && id > 0) ||
        !['CASH', 'CARD', 'LINE_PAY'].includes(input.method) ||
        !validMoney(input.expectedTotal) || !validMoney(input.amountPaid)) {
      throw new OrderError(400, '請提供完整帳單、付款方式及有效金額');
    }

    // 正式提交後用來回覆及通知的桌次、訂單和收據。
    const { table, orders, receipt } = await transaction(/* 同時完成收款紀錄、訂單結清及桌況更新 */ async (connection) => {
      const table = await lockTable(connection, tableId); // 先取得桌鎖以阻擋同桌加點。
      const cashier = await verifyCashier(connection, staff); // 鎖定後再次確認的實際收銀員。
      verifySession(table, input.sessionToken);
      if (table.status !== 'OCCUPIED') {
        throw new OrderError(409, '桌況已變更或帳單已結清，請重新確認');
      }

      // 按編號鎖定整桌所有未付款訂單，避免漏掉尚未上菜的部分。
      const [orders] = await connection.query<OrderRow[]>(
        `SELECT id, order_no, status, total_amount FROM orders
         WHERE table_id = ? AND session_token = ? AND status IN (?)
         ORDER BY id FOR UPDATE`, [table.id, table.session_token, unpaidStatuses]
      );
      // 核對後的應收、找零、折抵和分帳明細。
      const { due, change, discount, tenders } = validateBill(orders, input);
      // 本次付款實際涵蓋的訂單編號。
      const ids = orders.map(/* 擷取實際結帳的訂單編號 */ (order) => order.id);
      await connection.query("UPDATE orders SET status = 'PAID' WHERE id IN (?)", [ids]);

      await closeRequests(connection, table, cashier.id);
      await connection.query("UPDATE dining_tables SET status = 'NEEDS_CLEANING' WHERE id = ?", [table.id]);
      // 依下單快照和收銀身分建立的整桌收據。
      const receipt = {
        items: (await withItems(connection, orders)).flatMap(/* 將多筆訂單的餐點合併到收據 */ order => order.items),
        tableCode: table.table_code,
        cashier: { id: cashier.id, username: cashier.username, displayName: cashier.displayName },
        orderCount: orders.length,
        method: tenders[0]!.method, discount, tenders,
        totalDue: due / 100,
        amountPaid: input.amountPaid,
        changeGiven: change / 100,
        paidAt: new Date().toISOString(),
      };
      // 付款及收據寫入後的正式編號。
      const id = await recordReceipt(connection, cashier.id, orders, receipt);
      return { table, orders, receipt: { ...receipt, id } };
    });

    // 逐單通知本桌顧客，外場、收銀員和老闆的通知則每次結帳只送一次。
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
    notifyFinance(io, staff.user.id);
    void notifyStaff(io, ['reports'], 'report_updated', null);
    res.json({ message: `${table.table_code} 桌結帳完成！`, receipt });
  });

  // 依 req 的桌子編號和舊憑證清桌，成功後用 res 交付下一批顧客的新憑證。
  router.post('/pos/tables/:tableId/clear', async (req: AuthRequest, res) => {
    const tableId = parseId(req.params.tableId); // 要求清理的桌子編號。
    if (typeof req.body?.sessionToken !== 'string') {
      throw new OrderError(400, '請提供正確的桌位與桌次');
    }

    // 舊桌次及清桌完成後的新用餐憑證。
    const { table, newToken } = await transaction(/* 確認沒有待收款項後才重設桌位 */ async (connection) => {
      const table = await lockTable(connection, tableId); // 鎖定後重新核對能否清桌。
      await verifyCashier(connection, req.staff!);
      verifySession(table, req.body.sessionToken);
      if (table.status === 'AVAILABLE') {
        throw new OrderError(409, '此桌已完成清桌');
      }
      // 避免尚未收款就重設桌次的查詢結果。
      const [unpaidRows] = await connection.query<RowDataPacket[]>(
        `SELECT 1 FROM orders
         WHERE table_id = ? AND session_token = ? AND status IN (?) LIMIT 1`,
        [table.id, table.session_token, unpaidStatuses]
      );
      if (unpaidRows.length > 0) {
        throw new OrderError(409, '此桌尚有未結帳訂單，請先完成結帳再清桌');
      }

      await closeRequests(connection, table);
      // 為下一批顧客產生的全新憑證。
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
    const room = tableRoom(table.id, table.session_token); // 只通知和中斷舊顧客所在的頻道。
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
