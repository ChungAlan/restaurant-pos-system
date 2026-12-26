import { createHash } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { cents, OrderError, transaction } from './orders.js';

const daySeconds = 86400;
const taipeiOffset = 8 * 3600;
type Method = 'CASH' | 'CARD' | 'LINE_PAY';

interface Sale extends RowDataPacket {
  id: number;
  paid_seconds: number;
  order_no: string;
  table_code: string;
  cashier_id: number | null;
  username: string | null;
  display_name: string | null;
  method: Method;
  tenders: Array<{ method: Method; amount: number }> | null;
  discount: string;
  amount_due: string;
  amount_paid: string;
  change_given: string;
  order_amount: string;
  items_amount: string;
  base_amount: string;
  quantity: string;
}

export function parseDays(raw: unknown) {
  if (raw === undefined) {
    return 7;
  }
  if (raw !== '7' && raw !== '30' && raw !== '90') {
    throw new OrderError(400, '報表區間限 7、30 或 90 天');
  }
  return Number(raw);
}

// MySQL TIMESTAMP 以秒儲存。所有分組、顯示與匯出都用餐廳的台灣時間。
export function taipeiTime(seconds: number) {
  return new Date((Number(seconds) + taipeiOffset) * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

export async function reportRange(connection: PoolConnection, days: number) {
  const [clock] = await connection.query<RowDataPacket[]>('SELECT UNIX_TIMESTAMP() AS now_seconds');
  const now = Number(clock[0]!.now_seconds);
  const today = Math.floor((now + taipeiOffset) / daySeconds) * daySeconds - taipeiOffset;
  const start = today - (days - 1) * daySeconds;
  const dates = Array.from({ length: days }, (_, i) => taipeiTime(start + i * daySeconds).slice(0, 10));
  // 左閉右開。只讀取到這次查詢的當秒，避免未來時間的付款提前入帳。
  return { start, endExclusive: now + 1, dates, asOf: taipeiTime(now) };
}

export const paidFilter = `o.status = 'PAID' AND NOT EXISTS (
  SELECT 1 FROM receipt_orders ro JOIN receipts r ON r.id = ro.receipt_id
  WHERE ro.order_id = o.id AND r.refunded_at IS NOT NULL
) AND p.paid_at >= FROM_UNIXTIME(?) AND p.paid_at < FROM_UNIXTIME(?)`;

// 每筆付款只回傳一列。餐點只加總份數及歷史小計，不讓多筆明細重複累加收款。
async function readSales(connection: PoolConnection, days: number) {
  const range = await reportRange(connection, days);
  const bounds = [range.start, range.endExclusive];
  const [rows] = await connection.query<Sale[]>(
    `SELECT p.id, UNIX_TIMESTAMP(p.paid_at) AS paid_seconds, o.order_no, t.table_code,
            p.cashier_id, u.username, u.display_name, p.method, p.amount_due, p.amount_paid,
            p.change_given, o.total_amount AS order_amount, co.tenders, COALESCE(co.discount,0) AS discount,
            COALESCE(SUM(i.unit_price_snapshot * i.quantity), 0) AS items_amount,
            COALESCE(SUM(COALESCE(i.base_price_snapshot, i.unit_price_snapshot) * i.quantity), 0) AS base_amount,
            COALESCE(SUM(i.quantity), 0) AS quantity
     FROM payments p
     JOIN orders o ON o.id = p.order_id
     JOIN dining_tables t ON t.id = o.table_id
     LEFT JOIN receipt_orders co ON co.order_id = o.id
     LEFT JOIN users u ON u.id = p.cashier_id
     LEFT JOIN order_items i ON i.order_id = o.id AND i.status <> 'CANCELLED'
     WHERE ${paidFilter}
     GROUP BY p.id, o.id, t.id, u.id, co.order_id
     ORDER BY p.paid_at DESC, p.id DESC`, bounds
  );

  // 新收款即使發生在同一秒也能識別，沒有變動時可直接匯出原畫面。
  const version = createHash('sha256').update(range.dates.join(','));
  for (const row of rows) {
    version.update(JSON.stringify(row));
  }
  return { range, bounds, rows, snapshot: version.digest('hex') };
}

async function topItems(connection: PoolConnection, bounds: number[]) {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT ranked.menu_item_id, latest.item_name_snapshot, ranked.total_qty, ranked.revenue
     FROM (
       SELECT i.menu_item_id, MAX(i.id) AS latest_id, SUM(i.quantity) AS total_qty,
              SUM(i.unit_price_snapshot * i.quantity) AS revenue
       FROM payments p JOIN orders o ON o.id = p.order_id
       JOIN order_items i ON i.order_id = o.id AND i.status <> 'CANCELLED'
       WHERE ${paidFilter}
       GROUP BY i.menu_item_id
       ORDER BY total_qty DESC, revenue DESC, i.menu_item_id
       LIMIT 8
     ) ranked JOIN order_items latest ON latest.id = ranked.latest_id
     ORDER BY ranked.total_qty DESC, ranked.revenue DESC, ranked.menu_item_id`, bounds
  );
  return rows.map((item) => ({
    menuItemId: item.menu_item_id,
    name: item.item_name_snapshot,
    totalQty: Number(item.total_qty),
    totalRevenue: Number(item.revenue),
  }));
}

// 以 0.1% 為單位按最大餘數分配，避免三個百分比四捨五入後加總不等於 100%。
function methodShares(methods: Array<{ method: Method; count: number; amount: number }>, total: number) {
  const shares = methods.map((m) => ({
    ...m,
    units: total ? Math.floor(m.amount * 1000 / total) : 0,
    remainder: total ? (m.amount * 1000) % total : 0,
  }));
  if (total) {
    const extra = 1000 - shares.reduce((sum, m) => sum + m.units, 0);
    const ranked = [...shares].sort((a, b) => b.remainder - a.remainder);
    for (const m of ranked.slice(0, extra)) {
      m.units++;
    }
  }
  return shares.sort((a, b) => b.amount - a.amount).map((m) => ({
    method: m.method, count: m.count, totalAmount: m.amount / 100, percent: m.units / 10,
  }));
}

export function getAnalytics(days: number) {
  return transaction(async (connection) => {
    const { range, bounds, rows, snapshot } = await readSales(connection, days);
    const daily = range.dates.map((date) => ({ date, amount: 0, orderCount: 0 }));
    const hourly = Array.from({ length: 24 }, (_, h) => ({
      hour: String(h).padStart(2, '0') + ':00', amount: 0, orderCount: 0,
    }));
    const methods = new Map<Method, { method: Method; count: number; amount: number }>();
    const cashiers = new Map<number | null, {
      id: number | null; username: string | null; displayName: string | null; orderCount: number; amount: number;
    }>();
    let revenue = 0;
    let modifierRevenue = 0;
    let totalItemsSold = 0;
    let mismatchCount = 0;
    let itemDifference = 0;

    for (const row of rows) {
      const amount = cents(row.amount_due);
      const gross = amount + cents(row.discount);
      const difference = gross - cents(row.items_amount);
      if (difference !== 0 || gross !== cents(row.order_amount) ||
          amount !== cents(row.amount_paid) - cents(row.change_given)) {
        mismatchCount++;
      }
      itemDifference += difference;
      revenue += amount;
      modifierRevenue += cents(row.items_amount) - cents(row.base_amount);
      totalItemsSold += Number(row.quantity);

      const elapsed = row.paid_seconds - range.start;
      const day = daily[Math.floor(elapsed / daySeconds)]!;
      const hour = hourly[Math.floor((elapsed % daySeconds) / 3600)]!;
      const cashier = cashiers.get(row.cashier_id) ?? {
        id: row.cashier_id, username: row.username, displayName: row.display_name, amount: 0, orderCount: 0,
      };
      for (const bucket of [day, hour, cashier]) {
        bucket.amount += amount;
        bucket.orderCount++;
      }
      cashiers.set(row.cashier_id, cashier);
      for (const part of row.tenders ?? [{ method: row.method, amount: Number(row.amount_due) }]) {
        const method = methods.get(part.method) ?? { method: part.method, count: 0, amount: 0 };
        method.amount += cents(part.amount);
        method.count++;
        methods.set(part.method, method);
      }
    }

    return {
      days, snapshot,
      modifierRevenue: modifierRevenue / 100,
      period: { startDate: range.dates[0], endDate: range.dates.at(-1), asOf: range.asOf, timeZone: 'Asia/Taipei' },
      kpi: {
        totalRevenue: revenue / 100,
        paidOrderCount: rows.length,
        avgOrderValue: rows.length ? Math.round(revenue / rows.length) / 100 : 0,
        totalItemsSold,
      },
      reconciliation: { mismatchCount, itemDifference: itemDifference / 100 },
      dailyRevenue: daily.map(({ amount, ...row }) => ({ ...row, revenue: amount / 100 })),
      hourlyDistribution: hourly.map(({ amount, ...row }) => ({ ...row, revenue: amount / 100 })),
      topItems: await topItems(connection, bounds),
      paymentMethods: methodShares([...methods.values()], revenue),
      cashiers: [...cashiers.values()].sort((a, b) => b.amount - a.amount || (a.id ?? 0) - (b.id ?? 0))
        .map(({ amount, ...row }) => ({ ...row, revenue: amount / 100 })),
    };
  }, 'read');
}

function csvText(value: string) {
  const text = /^[\s]*[=+@-]/.test(value) ? "'" + value : value;
  if (/[,"\r\n]/.test(text)) {
    return '"' + text.replaceAll('"', '""') + '"';
  }
  return text;
}

export async function revenueCsv(days: number, requestedSnapshot: unknown) {
  const { rows, range, snapshot } = await transaction((connection) => readSales(connection, days), 'read');
  if (requestedSnapshot !== undefined && requestedSnapshot !== snapshot) {
    throw new OrderError(409, '報表資料已變更，請重新整理後再匯出');
  }
  const lines = [
    '結帳時間,訂單編號,桌號,收銀帳號,收銀人員,付款方式,應付金額,實收金額,找零金額,餐點小計,含折抵還原後差額,訂單金額,餐點原價小計,客製加價小計,折抵金額',
  ];
  for (const row of rows) {
    lines.push([
      taipeiTime(row.paid_seconds), csvText(row.order_no), csvText(row.table_code),
      csvText(row.username ?? ''), csvText(row.display_name ?? '未記錄'),
      row.tenders && row.tenders.length > 1 ? row.tenders.map(t => t.method + ' ' + t.amount.toFixed(2)).join(' + ') : row.method,
      row.amount_due, row.amount_paid, row.change_given, row.items_amount,
      ((cents(row.amount_due) + cents(row.discount) - cents(row.items_amount)) / 100).toFixed(2), row.order_amount,
      row.base_amount, ((cents(row.items_amount) - cents(row.base_amount)) / 100).toFixed(2), Number(row.discount).toFixed(2),
    ].join(','));
  }
  return {
    filename: `restaurant-revenue-${range.dates[0]}_${range.dates.at(-1)}.csv`,
    content: '\uFEFF' + lines.join('\r\n'),
  };
}
