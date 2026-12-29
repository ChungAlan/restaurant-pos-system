import { createHash, randomBytes } from 'node:crypto';
import { Router, type Response } from 'express';
import { consumeIngredients } from '../ingredients.js';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Server } from 'socket.io';
import { authenticate, requireRole, type AuthRequest } from '../middleware/auth.js';
import { changeAvailability, changeStatus } from '../kitchen.js';
import { notifyTable, openVisit, requestService, updateRequest } from '../service.js';
import { notifyStaff, orderRooms } from '../realtime.js';
import { readGroups, selectedChoices } from '../modifiers.js';
import {
  cents, isStation, lockTable, maxAmountCents, OrderError, parseId, tableRoom, transaction, unpaidStatuses, validMoney, withItems,
  type OrderRow, type TableRow,
} from '../orders.js';

interface OrderItemInput {
  menuItemId: number;
  quantity: number;
  expectedUnitPrice: number;
  choiceIds?: string[];
  note?: string;
}

interface OrderInput {
  guestLabel?: string;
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
  kitchen_sold_out: number;
}

/**
 * 檢查送單欄位、合計共用庫存需求，產生可核對重試內容的摘要。
 * @param input 從顧客端收到的訂單
 */
function validateOrder(input: OrderInput) {
  if (input.guestLabel !== undefined && (typeof input.guestLabel !== 'string' || input.guestLabel.length > 20)) {
    throw new OrderError(400, '點餐人稱呼最多 20 字');
  }
  // 桌號、用餐憑證、重試編號、品項及整單備註。
  const { tableCode, sessionToken, requestId, items, note } = input;
  if (typeof tableCode !== 'string' || !tableCode || typeof sessionToken !== 'string' || !sessionToken ||
      typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(requestId) ||
      !Array.isArray(items) || !items.length ||
      (note !== undefined && (typeof note !== 'string' || note.trim().length > 255))) {
    throw new OrderError(400, '訂單資料不完整或備註超過 255 字');
  }

  const quantities = new Map<number, number>(); // 同一餐點不同做法合併後要扣的總份數。
  // 逐行檢查餐點、份數、加價規格和備註。
  for (const item of items) {
    if (!item || !Number.isSafeInteger(item.menuItemId) || item.menuItemId <= 0 ||
        !Number.isSafeInteger(item.quantity) || item.quantity <= 0 ||
        !validMoney(item.expectedUnitPrice)) {
      throw new OrderError(400, '請確認品項、數量及單價');
    }
    const ids = item.choiceIds; // 顧客勾選的規格編號清單。
    if ('options' in item || (ids !== undefined && (!Array.isArray(ids) || ids.length > 288 ||
        new Set(ids).size !== ids.length || ids.some(/* 排除空白、非文字及過長的識別碼 */ id => typeof id !== 'string' || !id || id.length > 64))) ||
        (item.note !== undefined && (typeof item.note !== 'string' || item.note.length > 255))) {
      throw new OrderError(400, '餐點選項格式錯誤、重複或單品備註超過 255 字');
    }
    // 累計同餐點份數並防止超出資料庫範圍。
    const quantity = (quantities.get(item.menuItemId) ?? 0) + item.quantity;
    if (quantity > 2_147_483_647) {
      throw new OrderError(400, '餐點數量超過上限');
    }
    quantities.set(item.menuItemId, quantity);
  }

  // 排序選項並去掉多餘空白後的比對內容。
  const details = items.map(/* 整理要納入重試核對的欄位 */ (item) => [
    item.menuItemId, item.quantity, item.expectedUnitPrice, [...(item.choiceIds ?? [])].sort(),
    // 沒有單品備註的舊訂單仍可用原本的識別碼重試。
    ...(item.note?.trim() ? [item.note.trim()] : []),
  ]);
  const label = input.guestLabel?.trim(); // 整理後的點餐人稱呼。
  // 區分網路重送與同編號不同訂單的內容摘要。
  const hash = createHash('sha256').update(JSON.stringify([note?.trim() || '', details, ...(label ? [label] : [])])).digest('hex');
  return { quantities, hash };
}

/**
 * 讀回寫入後或重試命中的訂單和明細。
 * @param connection 目前下單交易連線
 * @param id 要查詢的訂單編號
 * @param tableCode 回傳給前端的桌號
 */
async function readOrder(connection: PoolConnection, id: number, tableCode: string) {
  // 已確認存在的訂單主檔資料。
  const [rows] = await connection.query<OrderRow[]>(
    'SELECT id, order_no, table_id, status, total_amount, note, guest_label, created_at FROM orders WHERE id = ?', [id]
  );
  const [order] = await withItems(connection, rows); // 補齊下單快照與目前製作狀態的訂單。
  if (!order) {
    throw new Error('找不到已寫入的訂單');
  }
  return { ...order, table_code: tableCode };
}

/**
 * 依桌次序列化送單操作，核對重試、價格和庫存後一次寫入。
 * @param input 包含桌次憑證、請求編號及餐點的送單資料
 */
async function createOrder(input: OrderInput) {
  const { quantities, hash } = validateOrder(input); // 驗證後的扣庫需求和重送比對值。
  const { tableCode, sessionToken, requestId, items, note } = input; // 建立訂單與核對桌次所需的資料。
  return transaction(/* 在同一交易核對桌次、建立訂單及扣庫 */ async (connection) => {
    const table = await lockTable(connection, tableCode); // 先鎖定桌次，避免加點和收款同時使用舊帳單。
    if (table.session_token !== sessionToken) {
      throw new OrderError(403, '桌位驗證失敗，請重新掃描桌上 QR Code');
    }

    // 先依桌次和請求編號找原單，讓回應遺失的顧客在餐點售罄、取消或結帳後仍能安全重試。
    const [existing] = await connection.query<RowDataPacket[]>(
      'SELECT id, request_hash FROM orders WHERE table_id = ? AND session_token = ? AND request_id = ?',
      [table.id, sessionToken, requestId]
    );
    const [previous] = existing; // 重試時核對摘要並回傳原單，避免再次扣庫。
    if (previous) {
      if (previous.request_hash !== hash) {
        throw new OrderError(409, '這次送單的內容與原訂單不同，請先核對已點紀錄');
      }
      return { created: false, order: await readOrder(connection, previous.id, table.table_code) };
    }
    if (table.status === 'NEEDS_CLEANING') {
      throw new OrderError(409, '本桌已結帳，無法繼續加點');
    }

    // 持有桌鎖時先讀取未付總額，確保加點後的整桌帳單仍能一次付清。
    const [balances] = await connection.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(total_amount), 0) AS due FROM orders
       WHERE table_id = ? AND session_token = ? AND status IN (?)`,
      [table.id, sessionToken, unpaidStatuses]
    );
    const balance = cents(balances[0]?.due ?? 0); // 本桌新增訂單前應付的整數分。
    // 按編號排序後統一鎖定順序，降低多桌共用餐點時的死鎖機會。
    const ids = [...quantities.keys()].sort(/* 依數字順序取得餐點鎖 */ (a, b) => a - b);
    // 受鎖保護的最新餐點、價格與庫存。
    const [menuRows] = await connection.query<MenuItemRow[]>(
      `SELECT id, name, price, stock, is_available, station, kitchen_sold_out FROM menu_items
       WHERE id IN (?) ORDER BY id FOR UPDATE`, [ids]
    );
    // 用餐點編號查找資料庫中的有效價格。
    const menu = new Map(menuRows.map(/* 建立編號到餐點資料的對照 */ (row) => [row.id, row]));
    const catalog = await readGroups(connection, ids, 'order'); // 下單時實際綁定的規格及選項。
    let total = 0;
    // 從伺服器資料重建的逐行價格與品項快照。
    const lines = items.map(/* 以資料庫內容驗證前端預期單價 */ (item) => {
      const row = menu.get(item.menuItemId); // 這一行餐點的即時供應狀態和底價。
      if (!row || row.is_available !== 1) {
        throw new OrderError(409, '餐點已停售，請重新確認購物車');
      }
      if (row.kitchen_sold_out) {
        throw new OrderError(409, `「${row.name}」已售完，請重新確認購物車`);
      }
      // 通過歸屬與數量驗證的選項資料。
      const choices = selectedChoices(catalog, row.id, item.choiceIds ?? []);
      // 底價加上所有選項後的單價，以分計算。
      const unit = choices.reduce(/* 逐項累加規格費用 */ (amount, choice) => amount + cents(choice.price), cents(row.price));
      if (unit !== cents(item.expectedUnitPrice)) {
        throw new OrderError(409, `「${row.name}」已調價，請重新確認購物車`);
      }
      total += unit * item.quantity;
      if (total + balance > maxAmountCents) {
        throw new OrderError(400, '整桌應付金額超過上限');
      }
      return [row.id, row.name, row.price, unit / 100, item.quantity, row.stock !== null,
        choices.length ? JSON.stringify(choices) : null, item.note?.trim() || null, row.station];
    });

    // 同品項跨規格只執行一次庫存扣減。
    for (const row of menuRows) {
      const qty = quantities.get(row.id) ?? 0; // 這個餐點的總需求份數。
      if (row.stock === null) {
        continue;
      }
      if (row.stock < qty) {
        throw new OrderError(409, `「${row.name}」庫存不足（剩餘 ${row.stock} 份）`);
      }
      await connection.query('UPDATE menu_items SET stock = stock - ? WHERE id = ?', [qty, row.id]);
    }

    // 新增的訂單編號，供明細及扣料紀錄使用。
    const [insert] = await connection.query<ResultSetHeader>(
      `INSERT INTO orders (order_no, table_id, session_token, request_id, request_hash, total_amount, note, guest_label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [`ORD-${randomBytes(10).toString('hex')}`, table.id, sessionToken, requestId, hash,
        total / 100, note?.trim() || null, input.guestLabel?.trim() || null]
    );
    await connection.query(
      `INSERT INTO order_items (order_id, menu_item_id, item_name_snapshot, base_price_snapshot,
        unit_price_snapshot, quantity, stock_deducted, options_json, item_note, station) VALUES ?`,
      [lines.map(/* 將新單編號補入各行明細 */ (line) => [insert.insertId, ...line])]
    );
    await consumeIngredients(connection, insert.insertId);
    if (table.status === 'AVAILABLE') {
      await openVisit(connection, table);
    }
    return { created: true, order: await readOrder(connection, insert.insertId, table.table_code) };
  });
}

/**
 * 建立顧客桌次、服務呼叫、送單及廚房進度路由。
 * @param io 交易完成後推播異動的即時服務
 */
export function createOrderRouter(io: Server) {
  const router = Router(); // 顧客與內場共用的訂單路由。

  // 核對 req 的桌號和憑證，以 res 回傳本次用餐明細並禁止快取。
  router.get('/tables/:tableCode/session', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const { tableCode } = req.params; // 掃碼網址對應的桌號。
    const token = req.get('X-Table-Session') ?? req.query.token; // 優先讀取桌次標頭並相容舊版連結。
    // 同一次讀取的用餐資訊、已點紀錄和服務請求。
    const session = await transaction(/* 讓桌況、訂單與呼叫來自同一資料快照 */ async (connection) => {
      // 指定桌號的狀態、容量和用餐資訊。
      const [tables] = await connection.query<TableRow[]>(
        `SELECT t.id, t.table_code, t.capacity, t.status, t.session_token, v.guest_count
         FROM dining_tables t LEFT JOIN dining_visits v ON v.table_id = t.id AND v.session_token = t.session_token
         WHERE t.table_code = ?`,
        [tableCode]
      );
      const [table] = tables; // 核對本次掃碼憑證的桌次。
      if (!table || table.session_token !== token) {
        throw new OrderError(403, '本桌已重置或 QR Code 無效，請重新掃描');
      }
      // 只取這批顧客的訂單。
      const [orders] = await connection.query<OrderRow[]>(
        `SELECT id, order_no, table_id, status, total_amount, note, guest_label, created_at FROM orders
         WHERE table_id = ? AND session_token = ? ORDER BY id DESC`, [table.id, token]
      );
      // 優先顯示尚待處理的近期服務呼叫。
      const [requests] = await connection.query<RowDataPacket[]>(
        `SELECT id, kind, note, status, created_at, accepted_at, finished_at FROM service_requests
         WHERE table_id = ? AND session_token = ?
         ORDER BY status IN ('PENDING','ACCEPTED') DESC, id DESC LIMIT 12`, [table.id, token]
      );
      return {
        requests,
        table: { id: table.id, tableCode: table.table_code, capacity: table.capacity, status: table.status, guestCount: table.guest_count },
        orders: await withItems(connection, orders),
      };
    }, 'read');
    res.json(session);
  });

  // 由 req 的桌次與服務類別建立呼叫，透過 res 回傳新建或重試命中的編號。
  router.post('/tables/:tableCode/requests', async (req, res) => {
    // 區分新呼叫和相同請求重試的結果。
    const { table, id, created } = await requestService(req.params.tableCode, req.body ?? {});
    if (created) {
      notifyTable(io, table);
    }
    res.status(created ? 201 : 200).json({ id });
  });

  // 核對 req 的桌次憑證和呼叫編號，撤回未受理的服務後以 res 確認。
  router.post('/tables/:tableCode/requests/:id/cancel', async (req, res) => {
    // 已取消服務的桌次，供各端同步。
    const table = await updateRequest(req.params.tableCode, parseId(req.params.id), req.body?.sessionToken, 'CANCELLED');
    notifyTable(io, table);
    res.json({ message: '已撤回呼叫' });
  });

  // 依 req.body 建立或取回同一張訂單，以 res 回覆結果，只有新單要推播。
  router.post('/orders', async (req, res) => {
    const input = (req.body ?? {}) as OrderInput; // 尚待後端驗證與重新計價的下單內容。
    const { order, created } = await createOrder(input); // 已確認的訂單與是否首次建立的標記。
    if (created) {
      void notifyStaff(io, orderRooms(order.items), 'new_order', /* 按收件工作站裁切訂單內容 */ (room: string) =>
        room.startsWith('kitchen:') ? {
          ...order, items: order.items.filter(/* 只傳送該工作站負責的餐點 */ item => 'kitchen:' + item.station === room),
        } : order
      );
      io.to(tableRoom(order.table_id, input.sessionToken)).emit('order_created', order);
      io.emit('menu_updated');
    }
    res.status(created ? 201 : 200).json({
      message: created ? '點餐成功，已送至廚房！' : '已確認原訂單，沒有重複送單',
      order,
    });
  });

  // 以 req 中的餐點編號及預期版本切換供應狀態，透過 res 確認變更。
  router.patch('/kitchen/menu/:id/availability', authenticate, requireRole('KITCHEN'), async (req: AuthRequest, res) => {
    await changeAvailability(req.staff!, parseId(req.params.id), req.body ?? {});
    io.emit('menu_updated');
    res.json({ message: '廚房供應狀態已更新' });
  });

  // 依 req.query.station 篩選廚房工作站，用 res 回傳仍需處理的品項。
  router.get('/orders/active', authenticate, requireRole('KITCHEN'), async (req, res) => {
    const { station } = req.query; // 內場可選的工作站篩選條件。
    if (station !== undefined && !isStation(station)) {
      throw new OrderError(400, '工作站無效');
    }
    // 按廚房站別組合的待處理訂單。
    const orders = await transaction(/* 在同一快照載入訂單與進度 */ async (connection) => {
      // 目前仍在製作流程中的訂單主檔。
      const [rows] = await connection.query<OrderRow[]>(
        `SELECT o.id, o.order_no, o.table_id, t.table_code, o.status, o.total_amount, o.note, o.guest_label, o.created_at
         FROM orders o JOIN dining_tables t ON o.table_id = t.id AND o.session_token = t.session_token
         WHERE o.status IN ('PENDING', 'PREPARING', 'READY') ORDER BY o.created_at, o.id`
      );
      const tickets = await withItems(connection, rows, station); // 含指定站別明細的單據。
      return tickets.map(/* 逐單移除已送達的餐點 */ order => ({ ...order, items: order.items.filter(/* 保留仍待內外場處理的行 */ item => item.status !== 'SERVED') }))
        .filter(/* 隱藏本站已無待辦的訂單 */ order => order.items.length);
    }, 'read');
    res.json({ orders });
  });

  /**
   * 處理整單及單項進度異動，提交後通知相關工作台與顧客。
   * @param req 帶有員工身分、訂單編號與目標進度的請求
   * @param res 回傳已確認狀態的 HTTP 回應
   */
  const updateStatus = async (req: AuthRequest, res: Response) => {
    // 通知桌次、製作進度、是否回補及受影響的品項。
    const { table, payload, restocked, lines } = await changeStatus(
      req.staff!, parseId(req.params.id), req.body ?? {},
      req.params.itemId === undefined ? undefined : parseId(req.params.itemId)
    );
    void notifyStaff(io, orderRooms(lines), 'order_status_updated', payload);
    io.to(tableRoom(table.id, table.session_token)).emit('order_status_updated', payload);
    if (restocked) {
      io.emit('menu_updated');
    }
    res.json({ message: '狀態更新成功', ...payload });
  };
  router.patch('/orders/:id/items/:itemId/status', authenticate, requireRole('KITCHEN', 'CASHIER'), updateStatus);
  router.patch('/orders/:id/status', authenticate, requireRole('KITCHEN', 'CASHIER'), updateStatus);

  return router;
}
