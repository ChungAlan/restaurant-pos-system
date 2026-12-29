import { audit } from './audit.js';
import { restoreIngredients } from './ingredients.js';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { sessionUser, type StaffSession } from './middleware/auth.js';
import { lockTable, OrderError, transaction, type OrderRow, type OrderStatus, type Station } from './orders.js';

interface Line extends RowDataPacket {
  id: number;
  station: Station;
  status: OrderStatus;
}

/**
 * 用餐點版本控制廚房的臨時售罄或恢復操作。
 * @param staff 已登入的工作台身分
 * @param id 要調整的餐點編號
 * @param input 售罄狀態與畫面所見的版本
 */
export function changeAvailability(staff: StaffSession, id: number, input: Record<string, unknown>) {
  const { soldOut, expectedRevision } = input; // 目標售罄標記與畫面上的餐點版本。
  if (!Number.isSafeInteger(id) || id <= 0 || typeof soldOut !== 'boolean' ||
      typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 1 || Object.keys(input).length !== 2) {
    throw new OrderError(400, '請只提供售完狀態和品項版本');
  }
  return transaction(/* 使用同一交易連線核對版本再切換供應狀態 */ async connection => {
    // 只更新仍在架且版本相符的餐點，零筆異動表示已下架或被其他人修改。
    const [result] = await connection.execute<ResultSetHeader>(
      `UPDATE menu_items SET kitchen_sold_out = ?, revision = revision + 1
       WHERE id = ? AND is_available = 1 AND revision = ? AND kitchen_sold_out <> ?`,
      [soldOut, id, expectedRevision, soldOut]
    );
    if (!result.affectedRows) {
      throw new OrderError(409, '餐點已變更或下架，請重新確認');
    }
    if (!await sessionUser(staff.id, staff.user.id, 'KITCHEN', connection)) {
      throw new OrderError(401, '登入已失效，請重新登入');
    }
  });
}

interface Change {
  status: OrderStatus;
  expectedStatus?: OrderStatus;
  expectedPendingIds?: number[];
}

// 各進度允許前往的下一個狀態。
const transitions: Record<OrderStatus, OrderStatus[]> = {
  PENDING: ['PREPARING', 'CANCELLED'],
  PREPARING: ['READY', 'CANCELLED'],
  READY: ['SERVED'],
  SERVED: [],
  PAID: [],
  CANCELLED: [],
};

/**
 * 取消時回補尚未開工且原本有扣庫存的餐點。
 * @param connection 取消交易的資料庫連線
 * @param orderId 要回補的訂單編號
 */
async function restoreStock(connection: PoolConnection, orderId: number) {
  // 依餐點彙整的未開工回補數量。
  const [items] = await connection.query<RowDataPacket[]>(
    `SELECT menu_item_id, SUM(quantity) AS qty FROM order_items
     WHERE order_id = ? AND status = 'PENDING' AND (stock_deducted = 1 OR stock_deducted IS NULL)
     GROUP BY menu_item_id ORDER BY menu_item_id`, [orderId]
  );
  // 逐一回補對應品項的限量庫存。
  for (const item of items) {
    await connection.query(
      'UPDATE menu_items SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL',
      [item.qty, item.menu_item_id]
    );
  }
}

/**
 * 驗證角色、原進度和工作範圍，更新品項後推算整單狀態。
 * @param staff 操作人員的登入資料
 * @param orderId 要異動的訂單編號
 * @param change 目標進度及前端預期的原狀態
 * @param itemId 逐項操作的明細編號，省略表示整單
 */
export function changeStatus(staff: StaffSession, orderId: number, change: Change, itemId?: number) {
  const { status, expectedStatus } = change; // 要求的目標狀態與畫面上的原始狀態。
  const single = itemId !== undefined; // 是否只操作一行餐點。
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || (single && (!Number.isSafeInteger(itemId) || itemId <= 0)) ||
      typeof status !== 'string' || !Object.hasOwn(transitions, status) ||
      ((single || status === 'CANCELLED') && !expectedStatus)) {
    throw new OrderError(400, '編號或狀態無效，逐項操作和取消時請提供原狀態');
  }
  // 依職務限制製作、上菜和取消權限。
  const allowed = staff.user.role === 'KITCHEN'
    ? status === 'PREPARING' || status === 'READY'
    : status === 'SERVED' || (!single && status === 'CANCELLED');
  if (!allowed) {
    throw new OrderError(403, '此職務無權執行這項訂單操作');
  }

  return transaction(/* 讓鎖定、回補及狀態更新一起成功或回滾 */ async connection => {
    // 先找出訂單所屬桌次，依照加點與結帳的順序鎖桌後再核對歸屬。
    const [lookup] = await connection.query<RowDataPacket[]>('SELECT table_id FROM orders WHERE id = ?', [orderId]);
    const [found] = lookup; // 初步定位的桌號資訊，鎖定後還需核對。
    if (!found) {
      throw new OrderError(404, '找不到該筆訂單');
    }
    const table = await lockTable(connection, found.table_id); // 在修改單據之前先鎖住桌次。
    if (!await sessionUser(staff.id, staff.user.id, staff.user.role, connection)) {
      throw new OrderError(401, '登入已失效，請重新登入');
    }
    // 鎖定後重新查詢訂單歸屬與狀態。
    const [rows] = await connection.query<OrderRow[]>(
      `SELECT order_no, status FROM orders
       WHERE id = ? AND table_id = ? AND session_token = ? FOR UPDATE`,
      [orderId, table.id, table.session_token]
    );
    const [order] = rows; // 確認仍可操作的訂單。
    if (!order || table.status !== 'OCCUPIED' || !transitions[order.status].length) {
      throw new OrderError(409, '訂單已更新或結束，請確認最新進度');
    }
    // 依明細編號鎖定的製作進度。
    const [lines] = await connection.query<Line[]>(
      'SELECT id, station, status FROM order_items WHERE order_id = ? ORDER BY id FOR UPDATE', [orderId]
    );
    if (status === 'CANCELLED' && lines.some(/* 已部分送餐的訂單不可整單取消 */ line => line.status === 'SERVED')) {
      throw new OrderError(409, '已有餐點送達，無法取消整單');
    }
    // 本次要更新的指定品項或全單未送達品項。
    const targets = lines.filter(/* 逐項時只選指定行，整單時排除已送達行 */ line => single ? line.id === itemId : line.status !== 'SERVED');
    const previous = single ? targets[0]?.status : order.status; // 判斷狀態轉換是否合法的起點。
    if (!previous || !targets.length || (expectedStatus !== undefined && previous !== expectedStatus) ||
        !transitions[previous].includes(status)) {
      throw new OrderError(409, '訂單狀態已改變或無法執行此操作，請確認最新進度');
    }
    if (status !== 'CANCELLED' && targets.some(/* 混合進度需要逐項操作 */ line => line.status !== previous)) {
      throw new OrderError(409, '餐點製作進度不同，請逐項操作');
    }
    // 取消確認期間其他工作站可能接單，必須重新核對仍可回補的未開工品項。
    const pending = lines.filter(/* 取出仍能回補的行 */ line => line.status === 'PENDING');
    const expected = change.expectedPendingIds; // 外場按下取消時所見的未開工清單。
    if (status === 'CANCELLED' && (expected !== undefined || (order.status === 'PREPARING' && pending.length))) {
      // 核對取消範圍是否已被其他工作站改變。
      const ids = new Set(pending.map(/* 擷取取消前的實際明細編號 */ line => line.id));
      if (!Array.isArray(expected) || expected.length !== ids.size || !expected.every(/* 逐個刪除以拒絕重複或不符的編號 */ id => ids.delete(id))) {
        throw new OrderError(409, '未開工的品項已變更，請重新確認取消範圍');
      }
    }
    const restocked = status === 'CANCELLED' && pending.length > 0; // 取消時是否需要同步重算可售量。
    if (status === 'CANCELLED') {
      await audit(connection, staff.user.id, '取消訂單', '訂單 #' + orderId, `取消 ${targets.length} 項，未動工 ${pending.length} 項`);
    }
    if (restocked) {
      await restoreStock(connection, orderId);
      await restoreIngredients(connection, orderId, staff.user.id);
    }
    // 依進度寫入製作、備妥或送達時間，送達另記員工。
    const time = status === 'PREPARING' ? ', started_at = NOW(3)' : status === 'READY' ? ', ready_at = NOW(3)' :
      status === 'SERVED' ? ', served_at = NOW(3), served_by = ?' : '';
    await connection.query(
      `UPDATE order_items SET status = ?${time} WHERE order_id = ? AND id IN (?)`,
      [status, ...(status === 'SERVED' ? [staff.user.id] : []), orderId, targets.map(/* 限定更新範圍 */ line => line.id)]
    );
    // 先套用已寫入的單項進度，再從尚未送達的餐點推算整單狀態。
    for (const line of targets) {
      line.status = status;
    }
    // 尚未交給顧客的餐點。
    const remaining = lines.filter(/* 排除已交給顧客的品項 */ line => line.status !== 'SERVED');
    // 全數送達才算送達，否則檢查剩餘品項是否都已備妥。
    const next = status === 'CANCELLED' ? 'CANCELLED' : !remaining.length ? 'SERVED' :
      remaining.every(/* 判斷剩餘品項是否可一起送餐 */ line => line.status === 'READY') ? 'READY' : 'PREPARING';
    if (order.status !== next) {
      await connection.query('UPDATE orders SET status = ? WHERE id = ?', [next, orderId]);
    }
    // 交由路由於交易提交後發送的進度資訊。
    const payload = {
      orderId, order_no: order.order_no, table_code: table.table_code, status: next,
      progressOnly: order.status === next, updated_at: new Date().toISOString(),
    };
    return { table, payload, restocked, lines };
  });
}
