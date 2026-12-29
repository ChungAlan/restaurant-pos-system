import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { pool } from './db.js';

export type OrderStatus = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'PAID' | 'CANCELLED';
// 仍應納入整桌未結帳金額的訂單狀態。
export const unpaidStatuses = ['PENDING', 'PREPARING', 'READY', 'SERVED'] satisfies OrderStatus[];
// 資料庫金額上限，單位為分。
export const maxAmountCents = 9_999_999_999; // DECIMAL(10, 2)

export const stations = ['HOT', 'FRY', 'DRINK'] as const; // 廚房允許使用的工作站代碼。
export type Station = typeof stations[number];
/**
 * 檢查站別是否在系統支援的清單內。
 * @param value 請求提供的站別值
 */
export function isStation(value: unknown): value is Station {
  return stations.some(/* 比對支援的工作站代號 */ station => station === value);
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

  /**
   * 建立可直接轉成 API 回應的業務錯誤。
   * @param status HTTP 錯誤狀態碼
   * @param message 可以提供給使用者的原因
   */
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * 只接受十進位正整數路徑，避免小數、科學記號或十六進位誤指其他資源。
 * @param raw Express 解析後的路徑參數，不適用於 A1 這類桌號
 */
export function parseId(raw: unknown) {
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new OrderError(400, '無效的編號');
  }
  return Number(raw);
}

/**
 * 統一交易提交、失敗回滾與連線回收。
 * 寫入先鎖桌，再鎖訂單，最後依 ID 鎖餐點。多次讀取則共用一份快照。
 * @param work 使用同一條資料庫連線執行的工作
 * @param mode 唯讀模式使用可重複讀取，寫入模式讀取已提交資料
 */
export async function transaction<T>(
  work: (connection: PoolConnection) => Promise<T>,
  mode: 'read' | 'write' = 'write'
): Promise<T> {
  const connection = await pool.getConnection(); // 從連線池借出的單一交易連線。
  try {
    await connection.query(mode === 'read'
      ? 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'
      : 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await connection.beginTransaction();
    const result = await work(connection); // 交易提交後才能交給呼叫端的結果。
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/**
 * 鎖住指定桌次，讓加點、結帳和清桌依序進行。
 * @param connection 進行異動的交易連線
 * @param key 數字代表資料表主鍵，字串代表桌號
 */
export async function lockTable(connection: PoolConnection, key: number | string) {
  // 只依參數型別選取固定欄位，值另以參數傳入。
  const column = typeof key === 'number' ? 'id' : 'table_code';
  // 加上列鎖的桌次查詢結果。
  const [tables] = await connection.query<TableRow[]>(
    `SELECT id, table_code, capacity, status, session_token, updated_at
     FROM dining_tables WHERE ${column} = ? FOR UPDATE`, [key]
  );
  const [table] = tables; // 取得鎖後讀出的最新桌況。
  if (!table) {
    throw new OrderError(404, '找不到該桌位');
  }
  return table;
}

/**
 * 組成只屬於這批用餐顧客的通知頻道。
 * @param tableId 桌子編號
 * @param sessionToken 該次用餐憑證
 */
export function tableRoom(tableId: number, sessionToken: string) {
  return `table:${tableId}:${sessionToken}`;
}

/**
 * 檢查金額有限、非負、未超過上限且最多兩位小數。
 * @param value 以元表示的待驗證金額
 */
export function validMoney(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 &&
    value <= maxAmountCents / 100 && Math.round(value * 100) / 100 === value;
}

/**
 * 將元換成整數分後再進行加總和比對。
 * @param amount 以元計價的數字或資料庫字串
 */
export function cents(amount: number | string) {
  return Math.round(Number(amount) * 100);
}

interface OrderLineRow extends RowDataPacket {
  order_id: number;
  station: Station;
}

/**
 * 批次讀取訂單明細並依工作站篩選，避免逐單查詢。
 * @param connection 讀取訂單的交易連線
 * @param orders 已取得的訂單主檔
 * @param station 限定的廚房站別，省略表示所有品項
 */
export async function withItems(connection: PoolConnection, orders: OrderRow[], station?: Station) {
  const byOrder = new Map<number, OrderLineRow[]>(); // 依訂單編號彙整的明細清單。
  if (orders.length > 0) {
    // 本批訂單的餐點快照及製作進度。
    const [items] = await connection.query<OrderLineRow[]>(
      `SELECT id, order_id, menu_item_id, station, item_name_snapshot, base_price_snapshot, unit_price_snapshot, quantity,
              options_json, item_note, status, started_at, ready_at, served_at
       FROM order_items WHERE order_id IN (?) ${station ? 'AND station = ?' : ''} ORDER BY id`,
      [orders.map(/* 一次取得本批單號 */ (order) => order.id), ...(station ? [station] : [])]
    );
    // 按查詢順序整理各行餐點。
    for (const item of items) {
      const list = byOrder.get(item.order_id) ?? []; // 這一行所屬訂單目前的明細。
      list.push(item);
      byOrder.set(item.order_id, list);
    }
  }
  return orders.filter(/* 指定工作站時隱藏沒有該站品項的訂單 */ order => !station || byOrder.has(order.id)).map(/* 組合主檔、數字金額及明細 */ (order) => ({
    ...order,
    total_amount: Number(order.total_amount),
    items: byOrder.get(order.id) ?? [],
  }));
}
