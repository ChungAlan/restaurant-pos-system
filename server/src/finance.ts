import { audit } from './audit.js';
import type { Router } from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Server } from 'socket.io';
import type { AuthRequest } from './middleware/auth.js';
import { notifyStaff } from './realtime.js';
import { verifyCashier } from './service.js';
import { cents, OrderError, transaction, validMoney, type OrderRow } from './orders.js';

type Method = 'CASH' | 'CARD' | 'LINE_PAY';
export interface Tender {
  method: Method;
  amount: number;
}

export function priceBill(gross: number, input: TenderInput) {
  const { method, discount = 0, amountPaid, tenders } = input;
  if (!validMoney(discount) || cents(discount) > gross) {
    throw new OrderError(400, '折抵金額超過帳單或格式錯誤');
  }
  const due = gross - cents(discount);
  const paid = cents(amountPaid);
  if (tenders !== undefined) {
    if (!Array.isArray(tenders) || !tenders.length || tenders.length > 30 ||
        tenders.some(t => !t || !['CASH', 'CARD', 'LINE_PAY'].includes(t.method) || !validMoney(t.amount) || t.amount <= 0) ||
        tenders.reduce((sum, t) => sum + cents(t.amount), 0) !== due || paid !== due) {
      throw new OrderError(400, '分帳金額需大於零，合計必須等於折抵後應付金額');
    }
    return { due, change: 0, discount, tenders: tenders.map(t => ({ method: t.method, amount: t.amount })) };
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

async function activeShift(connection: PoolConnection, userId: number, lock = false) {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT id, opening, opened_at FROM cashier_shifts WHERE active_cashier = ? ${lock ? 'FOR UPDATE' : ''}`, [userId]
  );
  return rows[0];
}

async function shiftBalance(connection: PoolConnection, shift: RowDataPacket) {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(net_cash), 0) AS cash FROM receipts WHERE shift_id = ? AND refunded_at IS NULL`, [shift.id]
  );
  return (cents(shift.opening) + cents(rows[0]!.cash)) / 100;
}

export async function recordReceipt(connection: PoolConnection, userId: number, orders: OrderRow[],
  snapshot: { totalDue: number; discount: number; tenders: Tender[]; changeGiven: number }) {
  const shift = await activeShift(connection, userId, true);
  const cash = snapshot.tenders.reduce((sum, t) => sum + (t.method === 'CASH' ? cents(t.amount) : 0), 0);
  const [receipt] = await connection.execute<ResultSetHeader>(
    'INSERT INTO receipts (cashier_id, shift_id, total_due, discount, net_cash, snapshot) VALUES (?,?,?,?,?,?)',
    [userId, shift?.id ?? null, snapshot.totalDue, snapshot.discount, cash / 100, JSON.stringify(snapshot)]
  );

  // 按累計原價比例分攤折抵，逐筆取累計值之差，避免各單四捨五入後少一分。
  const gross = orders.reduce((sum, order) => sum + cents(order.total_amount), 0);
  const net = cents(snapshot.totalDue);
  let basis = 0;
  let allocated = 0;
  let index = 0;
  let balance = cents(snapshot.tenders[0]!.amount);
  const payments = [];
  const parts = [];
  for (const order of orders) {
    const price = cents(order.total_amount);
    basis += price;
    const cumulative = gross ? Number((BigInt(basis) * BigInt(net) + BigInt(Math.floor(gross / 2))) / BigInt(gross)) : 0;
    const amount = cumulative - allocated;
    allocated = cumulative;
    let left = amount;
    const methods = new Map<Method, number>();
    while (left > 0) {
      const take = Math.min(balance, left);
      const { method } = snapshot.tenders[index]!;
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
    const tenders = [...methods].map(([method, value]) => ({ method, amount: value / 100 }));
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

export function registerFinance(router: Router, io: Server) {
  router.get('/pos/finance', async (req: AuthRequest, res) => {
    const id = req.staff!.user.id;
    const result = await transaction(async connection => {
      const shift = await activeShift(connection, id);
      const [receipts] = await connection.query<RowDataPacket[]>(
        'SELECT id, shift_id, snapshot, refunded_at, refund_reason FROM receipts WHERE cashier_id = ? ORDER BY id DESC LIMIT 30', [id]
      );
      const [closed] = await connection.query<RowDataPacket[]>(
        'SELECT id, counted, expected, closed_at FROM cashier_shifts WHERE cashier_id = ? AND closed_at IS NOT NULL ORDER BY id DESC LIMIT 10', [id]
      );
      return {
        shift: shift ? { ...shift, expected: await shiftBalance(connection, shift) } : null,
        closed,
        receipts: receipts.map(({ snapshot, ...row }) => ({ ...snapshot, ...row })),
      };
    }, 'read');
    res.set('Cache-Control', 'no-store').json(result);
  });

  router.post('/pos/shifts', async (req: AuthRequest, res) => {
    const opening = req.body?.opening;
    if (!validMoney(opening)) {
      throw new OrderError(400, '請確認開班備用金');
    }
    const id = await transaction(async connection => {
      const user = await verifyCashier(connection, req.staff!);
      const [row] = await connection.execute<ResultSetHeader>(
        'INSERT INTO cashier_shifts (cashier_id, opening) VALUES (?, ?)', [user.id, opening]
      );
      await audit(connection, user.id, '開班', '班次 #' + row.insertId, `備用金 ${opening} 元`);
      return row.insertId;
    });
    res.status(201).json({ id });
  });

  router.post('/pos/shifts/:id/close', async (req: AuthRequest, res) => {
    const counted = req.body?.counted;
    if (!validMoney(counted)) {
      throw new OrderError(400, '請輸入實際盤點金額');
    }
    const result = await transaction(async connection => {
      const user = await verifyCashier(connection, req.staff!);
      const shift = await activeShift(connection, user.id, true);
      if (!shift || shift.id !== Number(req.params.id)) {
        throw new OrderError(409, '班次已變更');
      }
      const expected = await shiftBalance(connection, shift);
      if (req.body.expected !== undefined && req.body.expected !== expected) {
        throw new OrderError(409, '應有現金已變更，請重新盤點');
      }
      await connection.execute(
        'UPDATE cashier_shifts SET closed_at = NOW(), counted = ?, expected = ? WHERE id = ?', [counted, expected, shift.id]
      );
      await audit(connection, user.id, '交班', '班次 #' + shift.id, `應有 ${expected} 元，實際 ${counted} 元`);
      return { expected, difference: (cents(counted) - cents(expected)) / 100 };
    });
    res.json(result);
  });

  router.post('/pos/receipts/:id/refund', async (req: AuthRequest, res) => {
    const reason = req.body?.reason;
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 100) {
      throw new OrderError(400, '退款須填寫原因，最多 100 字');
    }
    await transaction(async connection => {
      const user = await verifyCashier(connection, req.staff!);
      const shift = await activeShift(connection, user.id, true);
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE receipts SET refunded_at = NOW(), refund_reason = ?
         WHERE id = ? AND cashier_id = ? AND shift_id <=> ? AND refunded_at IS NULL`,
        [reason.trim(), Number(req.params.id), user.id, shift?.id ?? null]
      );
      if (!result.affectedRows) {
        throw new OrderError(409, '僅能退回本人當班尚未退款的收據');
      }
      await audit(connection, user.id, '退款', '收據 #' + Number(req.params.id), reason.trim());
    });
    void notifyStaff(io, ['reports'], 'report_updated', null);
    res.json({ message: '已登記整筆退款' });
  });
}
