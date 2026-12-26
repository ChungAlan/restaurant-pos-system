import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { pool } from './db.js';

export type OrderStatus = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'PAID' | 'CANCELLED';
export const unpaidStatuses = ['PENDING', 'PREPARING', 'READY', 'SERVED'] satisfies OrderStatus[];
export const maxAmountCents = 9_999_999_999; // DECIMAL(10, 2)

export const stations = ['HOT', 'FRY', 'DRINK'] as const;
export type Station = typeof stations[number];
export function isStation(value: unknown): value is Station {
  return stations.some(station => station === value);
}

export interface TableRow extends RowDataPacket {
  id: number;
  table_code: string;
  capacity: number;
  status: 'AVAILABLE' | 'OCCUPIED' | 'NEEDS_CLEANING';
  session_token: string;
  updated_at: Date;
}

export interface OrderRow extends RowDataPacket {
  id: number;
  order_no: string;
  table_id: number;
  status: OrderStatus;
  total_amount: string;
  note: string | null;
  created_at: Date;
}

export class OrderError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// 寫入先鎖桌，再鎖訂單，最後依 ID 鎖餐點。多次讀取則共用一份快照。
export async function transaction<T>(
  work: (connection: PoolConnection) => Promise<T>,
  mode: 'read' | 'write' = 'write'
): Promise<T> {
  const connection = await pool.getConnection();
  try {
    await connection.query(mode === 'read'
      ? 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'
      : 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function lockTable(connection: PoolConnection, key: number | string) {
  const column = typeof key === 'number' ? 'id' : 'table_code';
  const [tables] = await connection.query<TableRow[]>(
    `SELECT id, table_code, capacity, status, session_token, updated_at
     FROM dining_tables WHERE ${column} = ? FOR UPDATE`, [key]
  );
  const [table] = tables;
  if (!table) {
    throw new OrderError(404, '找不到該桌位');
  }
  return table;
}

export function tableRoom(tableId: number, sessionToken: string) {
  return `table:${tableId}:${sessionToken}`;
}

export function validMoney(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 &&
    value <= maxAmountCents / 100 && Math.round(value * 100) / 100 === value;
}

export function cents(amount: number | string) {
  return Math.round(Number(amount) * 100);
}

interface OrderLineRow extends RowDataPacket {
  order_id: number;
  station: Station;
}

export async function withItems(connection: PoolConnection, orders: OrderRow[], station?: Station) {
  const byOrder = new Map<number, OrderLineRow[]>();
  if (orders.length > 0) {
    const [items] = await connection.query<OrderLineRow[]>(
      `SELECT id, order_id, menu_item_id, station, item_name_snapshot, base_price_snapshot, unit_price_snapshot, quantity,
              options_json, item_note, status, started_at, ready_at, served_at
       FROM order_items WHERE order_id IN (?) ${station ? 'AND station = ?' : ''} ORDER BY id`,
      [orders.map((order) => order.id), ...(station ? [station] : [])]
    );
    for (const item of items) {
      const list = byOrder.get(item.order_id) ?? [];
      list.push(item);
      byOrder.set(item.order_id, list);
    }
  }
  return orders.filter(order => !station || byOrder.has(order.id)).map((order) => ({
    ...order,
    total_amount: Number(order.total_amount),
    items: byOrder.get(order.id) ?? [],
  }));
}
