import type { RowDataPacket } from 'mysql2/promise';
import { paidFilter, reportRange, taipeiTime } from './analytics.js';
import { cents, transaction } from './orders.js';

/**
 * 將報表比率與平均值四捨五入到小數兩位。
 * @param value 尚未格式化的數值
 */
const rounded = (value: number) => Math.round(value * 100) / 100;
/**
 * 轉換平均耗時，沒有樣本時保留空值。
 * @param value 資料庫傳回的秒數字串或空值
 */
const seconds = (value: string | null) => value == null ? null : rounded(Number(value));

/**
 * 用一致的查詢範圍比較前後期營運、成本及出餐效率。
 * @param days 包含今日的統計天數
 */
export function getOperations(days: number) {
  return transaction(/* 多個指標共用同一讀取快照 */ async connection => {
    const range = await reportRange(connection, days); // 以台北日期為準的本期區間。
    const bounds = [range.start, range.endExclusive]; // 包含起點、排除終點的 Unix 秒數。
    const shift = days * 86400; // 回推同長度比較期間所需的秒數。
    // 前一期的起訖時間。
    const previous = bounds.map(/* 將兩個邊界一起往前移動 */ time => time - shift);

    // 每張訂單只計一次原價及折抵，退款沖回原銷售日，分帳不增加營收。
    const [[sale]] = await connection.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(p.amount_due + COALESCE(ro.discount,0)),0) AS gross,
              COALESCE(SUM(ro.discount),0) AS discounts,
              COALESCE(SUM(IF(r.refunded_at IS NULL,0,p.amount_due)),0) AS refunds,
              COUNT(IF(r.refunded_at IS NULL,1,NULL)) AS orders
       FROM payments p JOIN orders o ON o.id = p.order_id
       LEFT JOIN receipt_orders ro ON ro.order_id = p.order_id LEFT JOIN receipts r ON r.id = ro.receipt_id
       WHERE o.status = 'PAID' AND p.paid_at >= FROM_UNIXTIME(?) AND p.paid_at < FROM_UNIXTIME(?)`, bounds
    );
    // 前期有效付款的淨營收。
    const [[last]] = await connection.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(p.amount_due),0) AS net FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE ${paidFilter}`, previous
    );
    // 本期扣除折抵和退款後的整數分。
    const net = cents(sale!.gross) - cents(sale!.discounts) - cents(sale!.refunds);
    const prior = cents(last!.net); // 計算成長率的前期基準，為零時不計成長率。
    // 依用餐桌次去重的人數及可計入人均消費的收入。
    const [[visit]] = await connection.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS visits, COUNT(guests) AS known, COALESCE(SUM(guests),0) AS guests,
              COALESCE(SUM(IF(guests IS NULL,0,amount)),0) AS known_amount
       FROM (
         SELECT SUM(p.amount_due) AS amount, MAX(v.guest_count) AS guests
         FROM payments p JOIN orders o ON o.id = p.order_id
         LEFT JOIN dining_visits v ON v.table_id = o.table_id AND v.session_token = o.session_token
         WHERE ${paidFilter} GROUP BY o.table_id, o.session_token
       ) visits`, bounds
    );
    // 先合併單品用到的多種原料，所有品項均有扣料紀錄時才計入整筆訂單的成本。
    const [[cost]] = await connection.query<RowDataPacket[]>(
      `WITH cost_lines AS (
         SELECT i.id, i.order_id, p.amount_due, SUM(-m.delta * m.unit_cost) AS cost
         FROM payments p JOIN orders o ON o.id = p.order_id JOIN order_items i ON i.order_id = o.id
         LEFT JOIN ingredient_movements m ON m.order_item_id = i.id AND m.kind = 'CONSUME'
         WHERE ${paidFilter} AND i.status <> 'CANCELLED'
         GROUP BY i.id, i.order_id, p.amount_due
       ), covered AS (
         SELECT order_id, MAX(amount_due) AS revenue, SUM(cost) AS total_cost FROM cost_lines
         GROUP BY order_id HAVING COUNT(*) = COUNT(cost)
       )
       SELECT COUNT(*) AS covered, COALESCE(SUM(revenue),0) AS revenue, COALESCE(SUM(total_cost),0) AS total
       FROM covered`, bounds
    );
    const coveredRevenue = cents(cost!.revenue); // 有完整成本資料的營收，單位為分。
    const totalCost = cents(cost!.total); // 同一批訂單的原料成本，單位為分。
    // 各工作站的份數、等待、製作和送餐耗時。
    const [stations] = await connection.query<RowDataPacket[]>(
      `SELECT i.station, COUNT(*) AS line_count, SUM(i.quantity) AS portions,
              AVG(TIMESTAMPDIFF(MICROSECOND, o.created_at, i.started_at)) / 1000000 AS waiting,
              AVG(TIMESTAMPDIFF(MICROSECOND, i.started_at, i.ready_at)) / 1000000 AS prep,
              AVG(TIMESTAMPDIFF(MICROSECOND, i.ready_at, i.served_at)) / 1000000 AS delivery
       FROM payments p JOIN orders o ON o.id = p.order_id JOIN order_items i ON i.order_id = o.id
       WHERE ${paidFilter} AND i.status = 'SERVED'
       GROUP BY i.station ORDER BY i.station`, bounds
    );
    // 依呼叫時間統計的受理和解決情況。
    const [[service]] = await connection.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS calls, COUNT(accepted_at) AS accepted, COUNT(IF(status='COMPLETED',1,NULL)) AS completed,
              AVG(TIMESTAMPDIFF(MICROSECOND, created_at, accepted_at)) / 1000000 AS response_time,
              AVG(IF(status='COMPLETED',TIMESTAMPDIFF(MICROSECOND, created_at, finished_at),NULL)) / 1000000 AS elapsed
       FROM service_requests WHERE created_at >= FROM_UNIXTIME(?) AND created_at < FROM_UNIXTIME(?)`, bounds
    );
    // 按建立時間統計的下單與取消筆數。
    const [[orders]] = await connection.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS placed, COUNT(IF(status='CANCELLED',1,NULL)) AS cancelled
       FROM orders WHERE created_at >= FROM_UNIXTIME(?) AND created_at < FROM_UNIXTIME(?)`, bounds
    );
    return {
      days, period: { start: range.dates[0], asOf: range.asOf,
        previousStart: taipeiTime(range.start - shift).slice(0, 10), previousEnd: taipeiTime(range.endExclusive - shift - 1) },
      sales: {
        gross: Number(sale!.gross), discounts: Number(sale!.discounts), refunds: Number(sale!.refunds),
        net: net / 100, orders: Number(sale!.orders), previous: prior / 100,
        growth: prior ? rounded(100 * (net - prior) / prior) : null,
      },
      visits: {
        count: visit!.visits, known: visit!.known, guests: Number(visit!.guests),
        perGuest: Number(visit!.guests) ? rounded(Number(visit!.known_amount) / Number(visit!.guests)) : null,
      },
      cost: {
        covered: cost!.covered, revenue: coveredRevenue / 100,
        total: cost!.covered ? totalCost / 100 : null,
        profit: cost!.covered ? (coveredRevenue - totalCost) / 100 : null,
        margin: coveredRevenue ? rounded(100 * (coveredRevenue - totalCost) / coveredRevenue) : null,
      },
      stations: stations.map(/* 整理各站份數並保留沒有時間樣本的空值 */ row => ({
        station: row.station, lines: row.line_count, portions: Number(row.portions),
        waitingSeconds: seconds(row.waiting), prepSeconds: seconds(row.prep), deliverySeconds: seconds(row.delivery),
      })),
      service: {
        calls: service!.calls, accepted: service!.accepted, completed: service!.completed,
        responseSeconds: seconds(service!.response_time), resolutionSeconds: seconds(service!.elapsed),
      },
      orders: { placed: orders!.placed, cancelled: orders!.cancelled },
    };
  }, 'read');
}
