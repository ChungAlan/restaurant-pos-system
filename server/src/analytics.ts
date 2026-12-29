import { createHash } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { cents, OrderError, transaction } from './orders.js';

const daySeconds = 86400; // 一個營業日的總秒數。
const taipeiOffset = 8 * 3600; // 台北與 UTC 的時差，單位為秒。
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

/**
 * 驗證報表區間並套用預設天數。
 * @param raw 查詢字串中的天數
 */
export function parseDays(raw: unknown) {
  if (raw === undefined) {
    return 7;
  }
  if (raw !== '7' && raw !== '30' && raw !== '90') {
    throw new OrderError(400, '報表區間限 7、30 或 90 天');
  }
  return Number(raw);
}

/**
 * 依台北時區格式化日期時間。
 * MySQL TIMESTAMP 以秒儲存。所有分組、顯示與匯出都用餐廳的台灣時間。
 * @param seconds 自 Unix 紀元起算的秒數
 */
export function taipeiTime(seconds: number) {
  return new Date((Number(seconds) + taipeiOffset) * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * 以資料庫時間計算區間，從首日台北零時到本次查詢當秒。
 * @param connection 讀取統一時鐘的資料庫連線
 * @param days 包含今天的日數
 */
export async function reportRange(connection: PoolConnection, days: number) {
  // 資料庫回傳的目前時間。
  const [clock] = await connection.query<RowDataPacket[]>('SELECT UNIX_TIMESTAMP() AS now_seconds');
  const now = Number(clock[0]!.now_seconds); // 轉為數字的 Unix 秒數。
  // 台北今日零時對應的 Unix 秒數。
  const today = Math.floor((now + taipeiOffset) / daySeconds) * daySeconds - taipeiOffset;
  const start = today - (days - 1) * daySeconds; // 報表第一天的台北零時。
  // 完整日期軸，沒有交易的日期也保留。
  const dates = Array.from({ length: days }, /* 依序產生各日的台北日期 */ (_, i) => taipeiTime(start + i * daySeconds).slice(0, 10));
  // 左閉右開。只讀取到這次查詢的當秒，避免未來時間的付款提前入帳。
  return { start, endExclusive: now + 1, dates, asOf: taipeiTime(now) };
}

// 報表共用的有效銷售條件，排除已沖回的收據。
export const paidFilter = `o.status = 'PAID' AND NOT EXISTS (
  SELECT 1 FROM receipt_orders ro JOIN receipts r ON r.id = ro.receipt_id
  WHERE ro.order_id = o.id AND r.refunded_at IS NOT NULL
) AND p.paid_at >= FROM_UNIXTIME(?) AND p.paid_at < FROM_UNIXTIME(?)`;

/**
 * 讀取已收款且未退款的訂單，為匯出產生資料版本。
 * 每筆付款只回傳一列。餐點只加總份數及歷史小計，不讓多筆明細重複累加收款。
 * @param connection 本次報表共用的交易連線
 * @param days 報表涵蓋天數
 */
async function readSales(connection: PoolConnection, days: number) {
  const range = await reportRange(connection, days); // 這次查詢的營業日期範圍。
  const bounds = [range.start, range.endExclusive]; // 左閉右開的時間條件，避免跨日重複計算。
  // 每張訂單的付款、折抵和餐點加總。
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

  // 摘要涵蓋每筆交易，即使同一秒內又有收款，也能在匯出前辨認資料版本已更新。
  const version = createHash('sha256').update(range.dates.join(','));
  // 依固定順序將每筆銷售納入版本。
  for (const row of rows) {
    version.update(JSON.stringify(row));
  }
  return { range, bounds, rows, snapshot: version.digest('hex') };
}

/**
 * 按實售份數排列熱銷品項，名稱沿用成交快照。
 * @param connection 讀取同一批交易的資料庫連線
 * @param bounds 起始秒數和不包含的結束秒數
 */
async function topItems(connection: PoolConnection, bounds: number[]) {
  // 依銷量、銷售額和餐點編號排序的結果。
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
  return rows.map(/* 將資料庫欄位轉為排行榜格式 */ (item) => ({
    menuItemId: item.menu_item_id,
    name: item.item_name_snapshot,
    totalQty: Number(item.total_qty),
    totalRevenue: Number(item.revenue),
  }));
}

/**
 * 以 0.1% 為單位按最大餘數分配，讓有營收時各方式的占比合計恰為 100%。
 * @param methods 各付款方式的筆數與金額，金額以分表示
 * @param total 所有方式的營收合計，單位為分
 */
function methodShares(methods: Array<{ method: Method; count: number; amount: number }>, total: number) {
  // 占比先向下取整到千分之一，保留餘數。
  const shares = methods.map(/* 計算各支付方式占比及餘數 */ (m) => ({
    ...m,
    units: total ? Math.floor(m.amount * 1000 / total) : 0,
    remainder: total ? (m.amount * 1000) % total : 0,
  }));
  if (total) {
    // 各項無條件捨去後仍待分配的單位數。
    const extra = 1000 - shares.reduce(/* 加總已分配的千分單位 */ (sum, m) => sum + m.units, 0);
    // 按照餘數由大到小分配尾差。
    const ranked = [...shares].sort(/* 讓最大餘數優先補足差額 */ (a, b) => b.remainder - a.remainder);
    // 餘數最大的幾種方式各補一個單位。
    for (const m of ranked.slice(0, extra)) {
      m.units++;
    }
  }
  return shares.sort(/* 依金額由高至低顯示 */ (a, b) => b.amount - a.amount).map(/* 把分換回元並把千分比轉成百分比 */ (m) => ({
    method: m.method, count: m.count, totalAmount: m.amount / 100, percent: m.units / 10,
  }));
}

/**
 * 在同一資料快照彙整營收、收銀員、付款方式與對帳資訊。
 * @param days 要查詢的營業日數
 */
export function getAnalytics(days: number) {
  return transaction(/* 讓多次查詢共用同一讀取快照 */ async (connection) => {
    // 共用的查詢區間、銷售明細及版本。
    const { range, bounds, rows, snapshot } = await readSales(connection, days);
    // 預先補齊無交易的日期。
    const daily = range.dates.map(/* 各日期的營收與筆數從零開始 */ (date) => ({ date, amount: 0, orderCount: 0 }));
    // 固定二十四個時段供圖表比較。
    const hourly = Array.from({ length: 24 }, /* 建立兩位數的小時標籤 */ (_, h) => ({
      hour: String(h).padStart(2, '0') + ':00', amount: 0, orderCount: 0,
    }));
    // 按付款方式累計金額與使用次數。
    const methods = new Map<Method, { method: Method; count: number; amount: number }>();
    // 依收銀員編號分組，保留未記名的歷史交易。
    const cashiers = new Map<number | null, {
      id: number | null; username: string | null; displayName: string | null; orderCount: number; amount: number;
    }>();
    let revenue = 0;
    let modifierRevenue = 0;
    let totalItemsSold = 0;
    let mismatchCount = 0;
    let itemDifference = 0;

    // 逐單核對後累計各項指標。
    for (const row of rows) {
      const amount = cents(row.amount_due); // 折抵後應收金額，單位為分。
      const gross = amount + cents(row.discount); // 加回折抵後的原價，供比對餐點明細。
      const difference = gross - cents(row.items_amount); // 原價與餐點明細的差額，單位為分。
      if (difference !== 0 || gross !== cents(row.order_amount) ||
          amount !== cents(row.amount_paid) - cents(row.change_given)) {
        mismatchCount++;
      }
      itemDifference += difference;
      revenue += amount;
      modifierRevenue += cents(row.items_amount) - cents(row.base_amount);
      totalItemsSold += Number(row.quantity);

      const elapsed = row.paid_seconds - range.start; // 從查詢起點到結帳的秒數。
      const day = daily[Math.floor(elapsed / daySeconds)]!; // 結帳當日的統計欄位。
      const hour = hourly[Math.floor((elapsed % daySeconds) / 3600)]!; // 結帳所在的台北時段。
      // 本筆付款所屬的收銀員統計。
      const cashier = cashiers.get(row.cashier_id) ?? {
        id: row.cashier_id, username: row.username, displayName: row.display_name, amount: 0, orderCount: 0,
      };
      // 同一筆收入同步累計至不同統計維度。
      for (const bucket of [day, hour, cashier]) {
        bucket.amount += amount;
        bucket.orderCount++;
      }
      cashiers.set(row.cashier_id, cashier);
      // 混合付款要按每筆實際方式分開計算。
      for (const part of row.tenders ?? [{ method: row.method, amount: Number(row.amount_due) }]) {
        // 這種付款方式已累計的筆數與金額。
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
      dailyRevenue: daily.map(/* 將每日金額轉回元 */ ({ amount, ...row }) => ({ ...row, revenue: amount / 100 })),
      hourlyDistribution: hourly.map(/* 將每時段金額轉回元 */ ({ amount, ...row }) => ({ ...row, revenue: amount / 100 })),
      topItems: await topItems(connection, bounds),
      paymentMethods: methodShares([...methods.values()], revenue),
      cashiers: [...cashiers.values()].sort(/* 按收銀業績排序並在同額時穩定顯示 */ (a, b) => b.amount - a.amount || (a.id ?? 0) - (b.id ?? 0))
        .map(/* 將各收銀員金額轉回元 */ ({ amount, ...row }) => ({ ...row, revenue: amount / 100 })),
    };
  }, 'read');
}

/**
 * 轉義雙引號並處理可能被試算表當作公式的文字。
 * @param value 準備寫入單一欄位的文字
 */
function csvText(value: string) {
  // 公式起始字元前加單引號，避免試算表自動執行。
  const text = /^[\s]*[=+@-]/.test(value) ? "'" + value : value;
  if (/[,"\r\n]/.test(text)) {
    return '"' + text.replaceAll('"', '""') + '"';
  }
  return text;
}

/**
 * 匯出與報表相符的營收明細，資料有變動時拒絕舊版本。
 * @param days 要匯出的天數
 * @param requestedSnapshot 畫面最後一次取得的報表版本
 */
export async function revenueCsv(days: number, requestedSnapshot: unknown) {
  // 匯出時重新讀取的銷售和版本。
  const { rows, range, snapshot } = await transaction(/* 沿用報表的篩選及版本計算 */ (connection) => readSales(connection, days), 'read');
  if (requestedSnapshot !== undefined && requestedSnapshot !== snapshot) {
    throw new OrderError(409, '報表資料已變更，請重新整理後再匯出');
  }
  // 先建立 CSV 欄名，再按查詢順序追加內容。
  const lines = [
    '結帳時間,訂單編號,桌號,收銀帳號,收銀人員,付款方式,應付金額,實收金額,找零金額,餐點小計,含折抵還原後差額,訂單金額,餐點原價小計,客製加價小計,折抵金額',
  ];
  // 每張有效訂單輸出一列。
  for (const row of rows) {
    lines.push([
      taipeiTime(row.paid_seconds), csvText(row.order_no), csvText(row.table_code),
      csvText(row.username ?? ''), csvText(row.display_name ?? '未記錄'),
      row.tenders && row.tenders.length > 1 ? row.tenders.map(/* 列出混合支付方式與各自金額 */ t => t.method + ' ' + t.amount.toFixed(2)).join(' + ') : row.method,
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
