import type { RowDataPacket } from 'mysql2/promise';
import { paidFilter, reportRange, taipeiTime } from './analytics.js';
import { cents, transaction } from './orders.js';

const rounded = (value: number) => Math.round(value * 100) / 100;
const seconds = (value: string | null) => value == null ? null : rounded(Number(value));

export function getOperations(days: number) {
  return transaction(async connection => {
    const range = await reportRange(connection, days);
    const bounds = [range.start, range.endExclusive];
    const shift = days * 86400;
    const previous = bounds.map(time => time - shift);

    // 每筆付款只計一次。退款沖回原銷售日，分帳不增加營收。
    const [[sale]] = await connection.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(p.amount_due + COALESCE(ro.discount,0)),0) AS gross,
              COALESCE(SUM(ro.discount),0) AS discounts,
              COALESCE(SUM(IF(r.refunded_at IS NULL,0,p.amount_due)),0) AS refunds,
              COUNT(IF(r.refunded_at IS NULL,1,NULL)) AS orders
       FROM payments p JOIN orders o ON o.id = p.order_id
       LEFT JOIN receipt_orders ro ON ro.order_id = p.order_id LEFT JOIN receipts r ON r.id = ro.receipt_id
       WHERE o.status = 'PAID' AND p.paid_at >= FROM_UNIXTIME(?) AND p.paid_at < FROM_UNIXTIME(?)`, bounds
    );
    const [[last]] = await connection.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(p.amount_due),0) AS net FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE ${paidFilter}`, previous
    );
    const net = cents(sale!.gross) - cents(sale!.discounts) - cents(sale!.refunds);
    const prior = cents(last!.net);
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
    // 先合併同品項的多種原料，再檢查整張單。未設配方的品項沒有成本資料。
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
    const coveredRevenue = cents(cost!.revenue);
    const totalCost = cents(cost!.total);
    const [stations] = await connection.query<RowDataPacket[]>(
      `SELECT i.station, COUNT(*) AS line_count, SUM(i.quantity) AS portions,
              AVG(TIMESTAMPDIFF(MICROSECOND, o.created_at, i.started_at)) / 1000000 AS waiting,
              AVG(TIMESTAMPDIFF(MICROSECOND, i.started_at, i.ready_at)) / 1000000 AS prep,
              AVG(TIMESTAMPDIFF(MICROSECOND, i.ready_at, i.served_at)) / 1000000 AS delivery
       FROM payments p JOIN orders o ON o.id = p.order_id JOIN order_items i ON i.order_id = o.id
       WHERE ${paidFilter} AND i.status = 'SERVED'
       GROUP BY i.station ORDER BY i.station`, bounds
    );
    const [[service]] = await connection.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS calls, COUNT(accepted_at) AS accepted, COUNT(IF(status='COMPLETED',1,NULL)) AS completed,
              AVG(TIMESTAMPDIFF(MICROSECOND, created_at, accepted_at)) / 1000000 AS response_time,
              AVG(IF(status='COMPLETED',TIMESTAMPDIFF(MICROSECOND, created_at, finished_at),NULL)) / 1000000 AS elapsed
       FROM service_requests WHERE created_at >= FROM_UNIXTIME(?) AND created_at < FROM_UNIXTIME(?)`, bounds
    );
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
      stations: stations.map(row => ({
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
