import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Server } from 'socket.io';
import { sessionUser, type StaffSession } from './middleware/auth.js';
import { lockTable, OrderError, tableRoom, transaction, type TableRow } from './orders.js';
import { notifyStaff } from './realtime.js';

/**
 * 讓目前桌次顧客和外場重讀最新桌況。
 * @param io 即時服務實例
 * @param table 已完成異動的桌次
 */
export function notifyTable(io: Server, table: TableRow) {
  void notifyStaff(io, ['pos'], 'table_updated', { tableId: table.id, tableCode: table.table_code });
  io.to(tableRoom(table.id, table.session_token)).emit('table_updated');
}

/**
 * 在交易中確認操作者仍有收銀權限。
 * @param connection 目前操作的交易連線
 * @param staff 請求通過驗證時的員工登入資料
 */
export async function verifyCashier(connection: PoolConnection, staff: StaffSession) {
  // 當下仍有效且具有正確職務的操作人。
  const user = await sessionUser(staff.id, staff.user.id, 'CASHIER', connection);
  if (!user) {
    throw new OrderError(401, '收銀員已登出或登入已失效，請重新登入');
  }
  return user;
}

/**
 * 擋下來自前一批用餐顧客或過期畫面的操作。
 * @param table 資料庫中的最新桌次
 * @param token 請求提交的用餐憑證
 */
export function verifySession(table: TableRow, token: unknown) {
  if (table.session_token !== token) {
    throw new OrderError(409, '本桌已換桌次，請重新確認');
  }
}

/**
 * 開啟用餐紀錄，支援外場開桌及顧客首次點餐。
 * 呼叫端已鎖桌。直接掃碼送單沒有可靠人數，留給外場補登。
 * @param connection 持有桌鎖的交易連線
 * @param table 目前桌次
 * @param count 已知用餐人數，自助開桌可省略
 * @param cashierId 手動開桌的收銀員編號
 */
export async function openVisit(connection: PoolConnection, table: TableRow, count?: number, cashierId?: number) {
  await connection.query(
    'INSERT INTO dining_visits (table_id, session_token, guest_count, opened_by, opened_at) VALUES (?, ?, ?, ?, NOW())',
    [table.id, table.session_token, count ?? null, cashierId ?? null]
  );
  await connection.query("UPDATE dining_tables SET status = 'OCCUPIED' WHERE id = ?", [table.id]);
}

/**
 * 檢查座位容量和舊人數後開桌或變更人數。
 * @param staff 操作人員登入身分
 * @param id 桌子編號
 * @param opening 是否要開新桌
 * @param input 桌次憑證、新人數及畫面上的舊人數
 */
export function setGuests(staff: StaffSession, id: number, opening: boolean, input: {
  sessionToken?: string; guestCount?: number; expectedGuestCount?: number | null;
}) {
  // 用餐憑證、目標人數和預期的先前人數。
  const { sessionToken, guestCount, expectedGuestCount } = input;
  if (!Number.isSafeInteger(id) || id < 1 || typeof sessionToken !== 'string' ||
      typeof guestCount !== 'number' || !Number.isSafeInteger(guestCount) || guestCount < 1 ||
      (!opening && expectedGuestCount !== null && !Number.isSafeInteger(expectedGuestCount))) {
    throw new OrderError(400, '請提供桌次及正確用餐人數');
  }

  return transaction(/* 持有桌鎖期間確認原人數及容量 */ async connection => {
    const table = await lockTable(connection, id); // 鎖定後取得的桌況和座位上限。
    const user = await verifyCashier(connection, staff); // 已重新核對的外場員工。
    verifySession(table, sessionToken);
    if (table.status !== (opening ? 'AVAILABLE' : 'OCCUPIED')) {
      throw new OrderError(409, '桌況已改變，請重新核對');
    }
    if (guestCount > table.capacity) {
      throw new OrderError(400, `此桌最多 ${table.capacity} 人`);
    }
    if (opening) {
      await openVisit(connection, table, guestCount, user.id);
    } else {
      // 最新登記人數，用來防止覆蓋他人修改。
      const [visits] = await connection.query<RowDataPacket[]>(
        'SELECT guest_count FROM dining_visits WHERE table_id = ? AND session_token = ?', [id, sessionToken]
      );
      if ((visits[0]?.guest_count ?? null) !== expectedGuestCount) {
        throw new OrderError(409, '用餐人數已調整，請核對最新人數');
      }
      // 升級時已在用餐的桌次可補人數，未知的開桌時間保留空值。
      await connection.query(
        `INSERT INTO dining_visits (table_id, session_token, guest_count) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE guest_count = ?`, [id, sessionToken, guestCount, guestCount]
      );
    }
    return table;
  });
}

/**
 * 鎖住並確認顧客仍可操作這桌服務。
 * @param connection 目前交易連線
 * @param code 顧客掃碼的桌號
 * @param token 本次用餐憑證
 */
async function guestTable(connection: PoolConnection, code: string, token: unknown) {
  const table = await lockTable(connection, code); // 顧客桌號對應的鎖定紀錄。
  if (token !== table.session_token) {
    throw new OrderError(403, '桌次已失效，請重新掃碼');
  }
  if (table.status !== 'OCCUPIED') {
    throw new OrderError(409, '請在開桌後、結帳前呼叫服務');
  }
  return table;
}

/**
 * 建立本桌服務需求並辨識重送和重複呼叫。
 * @param code 掃碼桌號
 * @param input 類別、補充說明、桌次憑證和請求編號
 */
export function requestService(code: string, input: {
  sessionToken?: string; requestId?: string; kind?: string; note?: string;
}) {
  const { kind, requestId, note = '' } = input; // 這次呼叫的服務、重試編號和補充需求。
  if (typeof kind !== 'string' || !['WATER', 'UTENSILS', 'ASSISTANCE', 'CHECKOUT'].includes(kind) ||
      typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(requestId) ||
      typeof note !== 'string' || note.length > 80) {
    throw new OrderError(400, '請選擇服務項目，備註最多 80 字');
  }
  return transaction(/* 同一交易內檢查重送和新增服務 */ async connection => {
    const table = await guestTable(connection, code, input.sessionToken); // 確認仍屬這批顧客的桌次。
    // 同次用餐已存在的相關呼叫。
    const [existing] = await connection.query<RowDataPacket[]>(
      `SELECT id, kind, note, request_id FROM service_requests WHERE table_id = ? AND session_token = ?
       AND (request_id = ? OR (kind = ? AND status IN ('PENDING','ACCEPTED')))`,
      [table.id, table.session_token, requestId, kind]
    );
    // 相同識別碼先前建立的服務紀錄。
    const retry = existing.find(/* 辨識相同請求的重試 */ row => row.request_id === requestId);
    if (retry && retry.kind === kind && retry.note === note.trim()) {
      return { table, id: retry.id, created: false };
    }
    if (existing.length) {
      throw new OrderError(409, '本桌已有這項需求或呼叫內容已變更，請確認服務紀錄');
    }
    // 新呼叫的資料庫編號來源。
    const [result] = await connection.execute<ResultSetHeader>(
      'INSERT INTO service_requests (table_id,session_token,request_id,kind,note) VALUES (?,?,?,?,?)',
      [table.id, table.session_token, requestId, kind, note.trim()]
    );
    return { table, id: result.insertId, created: true };
  });
}

/**
 * 依角色與當前進度受理、完成或取消服務，避免多人重複處理。
 * @param key 顧客傳桌號，外場傳桌子編號
 * @param id 服務紀錄編號
 * @param token 本次用餐憑證
 * @param status 要求的新進度
 * @param staff 由員工操作時提供登入資料
 */
export function updateRequest(key: string | number, id: number, token: unknown, status: unknown, staff?: StaffSession) {
  if (!Number.isSafeInteger(id) || id < 1 || typeof token !== 'string' || typeof status !== 'string' ||
      (staff ? status !== 'ACCEPTED' && status !== 'COMPLETED' : status !== 'CANCELLED')) {
    throw new OrderError(400, '服務編號或操作無效');
  }
  return transaction(/* 確認桌次與操作者後更新服務進度 */ async connection => {
    // 按顧客桌號或員工提供的主鍵鎖桌。
    const table = typeof key === 'string' ? await guestTable(connection, key, token) : await lockTable(connection, key);
    verifySession(table, token);
    const user = staff && await verifyCashier(connection, staff); // 員工操作時記錄受理或完成者。
    // 依動作選擇受理或結束時間和人員欄位。
    const fields = status === 'ACCEPTED' ? 'accepted_at = NOW(3), accepted_by' : 'finished_at = NOW(3), finished_by';
    // 以原狀態為更新條件，零列表示已被其他人處理。
    const [result] = await connection.execute<ResultSetHeader>(
      `UPDATE service_requests SET status = ?, ${fields} = ?
       WHERE table_id = ? AND session_token = ? AND id = ? AND status = ?`,
      [status, user?.id ?? null, table.id, token, id, status === 'COMPLETED' ? 'ACCEPTED' : 'PENDING']
    );
    if (!result.affectedRows) {
      throw new OrderError(409, '服務進度已變更，請核對最新紀錄');
    }
    return table;
  });
}

/**
 * 桌次結束時關閉未完成呼叫，收款時將結帳需求記為完成。
 * @param connection 收款或清桌交易連線
 * @param table 即將結束的桌次
 * @param cashier 執行收款的人員，清桌時可省略
 */
export async function closeRequests(connection: PoolConnection, table: TableRow, cashier?: number) {
  await connection.query(
    `UPDATE service_requests SET status = IF(kind = 'CHECKOUT' AND ? IS NOT NULL, 'COMPLETED', 'CANCELLED'),
            finished_at = NOW(3), finished_by = ?
     WHERE table_id = ? AND session_token = ? AND status IN ('PENDING','ACCEPTED')`,
    [cashier ?? null, cashier ?? null, table.id, table.session_token]
  );
}
