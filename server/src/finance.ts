import { audit } from './audit.js';
import type { Router } from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Server } from 'socket.io';
import type { AuthRequest } from './middleware/auth.js';
import { notifyFinance, notifyStaff } from './realtime.js';
import { verifyCashier } from './service.js';
import { cents, OrderError, parseId, transaction, validMoney, type OrderRow } from './orders.js';

type Method = 'CASH' | 'CARD' | 'LINE_PAY';
export interface Tender {
  method: Method;
  amount: number;
}

/**
 * 核對帳單折抵、分帳與實收，回傳應收和找零的整數分。
 * @param gross 整桌原價合計，單位為分
 * @param input 付款方式及以元輸入的實收、折抵和分帳
 */
export function priceBill(gross: number, input: TenderInput) {
  const { method, discount = 0, amountPaid, tenders } = input; // 付款方式、選填折抵、實收和拆分項目。
  if (!validMoney(discount) || cents(discount) > gross) {
    throw new OrderError(400, '折抵金額超過帳單或格式錯誤');
  }
  const due = gross - cents(discount); // 折抵後應收的整數分。
  const paid = cents(amountPaid); // 換算為分的實收金額。
  if (tenders !== undefined) {
    if (!Array.isArray(tenders) || !tenders.length || tenders.length > 30 ||
        tenders.some(/* 核對方式與正金額限制 */ t => !t || !['CASH', 'CARD', 'LINE_PAY'].includes(t.method) || !validMoney(t.amount) || t.amount <= 0) ||
        tenders.reduce(/* 以分確認合計等於應付 */ (sum, t) => sum + cents(t.amount), 0) !== due || paid !== due) {
      throw new OrderError(400, '分帳金額需大於零，合計必須等於折抵後應付金額');
    }
    return { due, change: 0, discount, tenders: tenders.map(/* 只保留已驗證的欄位 */ t => ({ method: t.method, amount: t.amount })) };
  }
  if (method !== 'CASH' && paid !== due) {
    throw new OrderError(409, '付款金額與應付總額不符，請重新核對');
  }
  if (paid < due) {
    throw new OrderError(400, `實收現金不足（應付 NT$ ${due / 100}）`);
  }
  return { due, change: paid - due, discount, tenders: [{ method, amount: due / 100 }] };
}

export interface TenderInput {
  method: Method;
  amountPaid: number;
  discount?: number;
  tenders?: Tender[];
}

/**
 * 讀取收銀員尚未結束的班次。
 * @param connection 目前交易連線
 * @param userId 收銀員編號
 * @param lock 寫入時鎖定班次，避免與交班同時修改
 */
async function activeShift(connection: PoolConnection, userId: number, lock = false) {
  // 收銀員尚未交班的唯一班次。
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT id, opening, opened_at FROM cashier_shifts WHERE active_cashier = ? ${lock ? 'FOR UPDATE' : ''}`, [userId]
  );
  return rows[0];
}

/**
 * 計算班次的預期現金，排除已退款及非現金收入。
 * @param connection 目前交易連線
 * @param shift 包含班次編號與備用金的紀錄
 */
async function shiftBalance(connection: PoolConnection, shift: RowDataPacket) {
  // 此班次未沖回的現金淨額。
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(net_cash), 0) AS cash FROM receipts WHERE shift_id = ? AND refunded_at IS NULL`, [shift.id]
  );
  return (cents(shift.opening) + cents(rows[0]!.cash)) / 100;
}

/**
 * 在收款交易內保存收據，將折抵與混合支付分配到各訂單。
 * @param connection 結帳交易連線
 * @param userId 經驗證的收銀員編號
 * @param orders 這次一併結清的訂單
 * @param snapshot 付款、折抵和找零的結帳快照
 */
export async function recordReceipt(connection: PoolConnection, userId: number, orders: OrderRow[],
  snapshot: { totalDue: number; discount: number; tenders: Tender[]; changeGiven: number }) {
  // 鎖定目前班次，未開班的收據不歸入其他班次。
  const shift = await activeShift(connection, userId, true);
  // 分帳中實際進入錢櫃的金額，單位為分。
  const cash = snapshot.tenders.reduce(/* 只計入現金支付部分 */ (sum, t) => sum + (t.method === 'CASH' ? cents(t.amount) : 0), 0);
  // 新收據的寫入結果，供關聯各張訂單。
  const [receipt] = await connection.execute<ResultSetHeader>(
    'INSERT INTO receipts (cashier_id, shift_id, total_due, discount, net_cash, snapshot) VALUES (?,?,?,?,?,?)',
    [userId, shift?.id ?? null, snapshot.totalDue, snapshot.discount, cash / 100, JSON.stringify(snapshot)]
  );

  // 用整桌原價按累計比例分攤折抵，取相鄰累計值之差，避免逐單四捨五入導致帳款差一分。
  const gross = orders.reduce(/* 加總原始訂單金額 */ (sum, order) => sum + cents(order.total_amount), 0);
  const net = cents(snapshot.totalDue); // 折抵後所有訂單的應收總額，單位為分。
  let basis = 0;
  let allocated = 0;
  let index = 0;
  let balance = cents(snapshot.tenders[0]!.amount);
  const payments = []; // 待一次寫入的逐單付款資料。
  const parts = []; // 收據與各訂單的折抵和付款分配。
  // 按相同順序累計各張訂單的原價。
  for (const order of orders) {
    const price = cents(order.total_amount); // 本單折抵前的整數分。
    basis += price;
    // 用大整數計算累計比例，避免乘法超過安全整數範圍。
    const cumulative = gross ? Number((BigInt(basis) * BigInt(net) + BigInt(Math.floor(gross / 2))) / BigInt(gross)) : 0;
    const amount = cumulative - allocated; // 本單分得的淨額，取相鄰兩次累計值之差。
    allocated = cumulative;
    let left = amount;
    const methods = new Map<Method, number>(); // 合併同一訂單內相同付款方式的金額。
    while (left > 0) {
      const take = Math.min(balance, left); // 本筆支付餘額和本單尚缺金額中較小者。
      const { method } = snapshot.tenders[index]!; // 正在分配的款項所用的支付方式。
      methods.set(method, (methods.get(method) ?? 0) + take);
      left -= take;
      balance -= take;
      if (!balance && index + 1 < snapshot.tenders.length) {
        index++;
        balance = cents(snapshot.tenders[index]!.amount);
      }
    }
    if (!methods.size) {
      methods.set(snapshot.tenders[0]!.method, 0);
    }
    // 換回元後保留在收據明細的各方式金額。
    const tenders = [...methods].map(/* 將各方式金額換算為元 */ ([method, value]) => ({ method, amount: value / 100 }));
    // 整桌找零只記在第一張付款，避免重複加總。
    const change: number = payments.length ? 0 : cents(snapshot.changeGiven);
    payments.push([order.id, userId, tenders[0]!.method, amount / 100, (amount + change) / 100, change / 100]);
    parts.push([order.id, receipt.insertId, (price - amount) / 100, JSON.stringify(tenders)]);
  }
  await connection.query(
    'INSERT INTO payments (order_id, cashier_id, method, amount_due, amount_paid, change_given) VALUES ?', [payments]
  );
  await connection.query('INSERT INTO receipt_orders (order_id, receipt_id, discount, tenders) VALUES ?', [parts]);
  await audit(connection, userId, '收款', '收據 #' + receipt.insertId, `實收 ${snapshot.totalDue} 元，折抵 ${snapshot.discount} 元`);
  return receipt.insertId;
}

/**
 * 註冊個人收據、開交班及整筆退款路由。
 * @param router 已套用收銀權限的路由
 * @param io 交易完成後通知同帳號工作台的即時服務
 */
export function registerFinance(router: Router, io: Server) {
  // 依 req.staff 查詢本人班次和最近收據，以 res 回傳禁止快取的帳務快照。
  router.get('/pos/finance', async (req: AuthRequest, res) => {
    const id = req.staff!.user.id; // 從登入身分取得的查詢對象。
    // 同一資料快照內的班次與收據。
    const result = await transaction(/* 用同一讀取快照核對班次及收據 */ async connection => {
      const shift = await activeShift(connection, id); // 本人目前的班次。
      // 本人最近三十張收據與退款狀態。
      const [receipts] = await connection.query<RowDataPacket[]>(
        'SELECT id, shift_id, snapshot, refunded_at, refund_reason FROM receipts WHERE cashier_id = ? ORDER BY id DESC LIMIT 30', [id]
      );
      // 最近十筆交班及帳面、實點金額。
      const [closed] = await connection.query<RowDataPacket[]>(
        'SELECT id, counted, expected, closed_at FROM cashier_shifts WHERE cashier_id = ? AND closed_at IS NOT NULL ORDER BY id DESC LIMIT 10', [id]
      );
      return {
        shift: shift ? { ...shift, expected: await shiftBalance(connection, shift) } : null,
        closed,
        receipts: receipts.map(/* 展開結帳快照並套用目前退款狀態 */ ({ snapshot, ...row }) => ({ ...snapshot, ...row })),
      };
    }, 'read');
    res.set('Cache-Control', 'no-store').json(result);
  });

  // 以 req.body.opening 登記本人的開班備用金，用 res 回傳班次編號。
  router.post('/pos/shifts', async (req: AuthRequest, res) => {
    const opening = req.body?.opening; // 收銀員填報的開班備用金。
    if (!validMoney(opening)) {
      throw new OrderError(400, '請確認開班備用金');
    }
    // 開班交易成功後取得的班次編號。
    const id = await transaction(/* 鎖定身分後避免建立重複班次 */ async connection => {
      const user = await verifyCashier(connection, req.staff!); // 鎖定後重新驗證的收銀員。
      // 新增班次的結果，含自動編號。
      const [row] = await connection.execute<ResultSetHeader>(
        'INSERT INTO cashier_shifts (cashier_id, opening) VALUES (?, ?)', [user.id, opening]
      );
      await audit(connection, user.id, '開班', '班次 #' + row.insertId, `備用金 ${opening} 元`);
      return row.insertId;
    });
    notifyFinance(io, req.staff!.user.id);
    res.status(201).json({ id });
  });

  // 按 req 指定的班次核對實點金額，將交班結果寫入 res。
  router.post('/pos/shifts/:id/close', async (req: AuthRequest, res) => {
    const shiftId = parseId(req.params.id); // 路徑指定的待結算班次。
    const counted = req.body?.counted; // 交班時實際清點的現金。
    if (!validMoney(counted)) {
      throw new OrderError(400, '請輸入實際盤點金額');
    }
    // 交班完成後的帳面和實點差異。
    const result = await transaction(/* 在同一次交易計算帳面現金並結束班次 */ async connection => {
      const user = await verifyCashier(connection, req.staff!); // 交班前重新驗證的操作人。
      const shift = await activeShift(connection, user.id, true); // 鎖定後再次核對的本人班次。
      if (!shift || shift.id !== shiftId) {
        throw new OrderError(409, '班次已變更');
      }
      const expected = await shiftBalance(connection, shift); // 備用金加上未退款的現金淨額。
      if (req.body.expected !== undefined && req.body.expected !== expected) {
        throw new OrderError(409, '應有現金已變更，請重新盤點');
      }
      await connection.execute(
        'UPDATE cashier_shifts SET closed_at = NOW(), counted = ?, expected = ? WHERE id = ?', [counted, expected, shift.id]
      );
      await audit(connection, user.id, '交班', '班次 #' + shift.id, `應有 ${expected} 元，實際 ${counted} 元`);
      return { expected, difference: (cents(counted) - cents(expected)) / 100 };
    });
    notifyFinance(io, req.staff!.user.id);
    res.json(result);
  });

  // 以 req 中的收據編號、操作人及原因登記退款，交易完成才用 res 確認。
  router.post('/pos/receipts/:id/refund', async (req: AuthRequest, res) => {
    const receiptId = parseId(req.params.id); // 已驗證格式的目標收據編號。
    const reason = req.body?.reason; // 供帳務追蹤的退款事由。
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 100) {
      throw new OrderError(400, '退款須填寫原因，最多 100 字');
    }
    await transaction(/* 驗證歸屬及狀態後一次完成退款與稽核 */ async connection => {
      const user = await verifyCashier(connection, req.staff!); // 執行沖回的已驗證收銀員。
      const shift = await activeShift(connection, user.id, true); // 限制只能處理本人相符班次的收據。
      // 由實際更新列數判斷是否可退款，避免重複沖回。
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE receipts SET refunded_at = NOW(), refund_reason = ?
         WHERE id = ? AND cashier_id = ? AND shift_id <=> ? AND refunded_at IS NULL`,
        [reason.trim(), receiptId, user.id, shift?.id ?? null]
      );
      if (!result.affectedRows) {
        throw new OrderError(409, '僅能退回本人當班尚未退款的收據');
      }
      await audit(connection, user.id, '退款', '收據 #' + receiptId, reason.trim());
    });
    notifyFinance(io, req.staff!.user.id);
    void notifyStaff(io, ['reports'], 'report_updated', null);
    res.json({ message: '已登記整筆退款' });
  });
}
