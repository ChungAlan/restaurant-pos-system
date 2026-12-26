import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Server } from 'socket.io';
import { sessionUser, type StaffSession } from './middleware/auth.js';
import { lockTable, OrderError, tableRoom, transaction, type TableRow } from './orders.js';
import { notifyStaff } from './realtime.js';

export function notifyTable(io: Server, table: TableRow) {
  void notifyStaff(io, ['pos'], 'table_updated', { tableId: table.id, tableCode: table.table_code });
  io.to(tableRoom(table.id, table.session_token)).emit('table_updated');
}

export async function verifyCashier(connection: PoolConnection, staff: StaffSession) {
  const user = await sessionUser(staff.id, staff.user.id, 'CASHIER', connection);
  if (!user) {
    throw new OrderError(401, '收銀員已登出或登入已失效，請重新登入');
  }
  return user;
}

export function verifySession(table: TableRow, token: unknown) {
  if (table.session_token !== token) {
    throw new OrderError(409, '本桌已換桌次，請重新確認');
  }
}

// 呼叫端已鎖桌。直接掃碼送單沒有可靠人數，留給外場補登。
export async function openVisit(connection: PoolConnection, table: TableRow, count?: number, cashierId?: number) {
  await connection.query(
    'INSERT INTO dining_visits (table_id, session_token, guest_count, opened_by, opened_at) VALUES (?, ?, ?, ?, NOW())',
    [table.id, table.session_token, count ?? null, cashierId ?? null]
  );
  await connection.query("UPDATE dining_tables SET status = 'OCCUPIED' WHERE id = ?", [table.id]);
}

export function setGuests(staff: StaffSession, id: number, opening: boolean, input: {
  sessionToken?: string; guestCount?: number; expectedGuestCount?: number | null;
}) {
  const { sessionToken, guestCount, expectedGuestCount } = input;
  if (!Number.isSafeInteger(id) || id < 1 || typeof sessionToken !== 'string' ||
      typeof guestCount !== 'number' || !Number.isSafeInteger(guestCount) || guestCount < 1 ||
      (!opening && expectedGuestCount !== null && !Number.isSafeInteger(expectedGuestCount))) {
    throw new OrderError(400, '請提供桌次及正確用餐人數');
  }

  return transaction(async connection => {
    const table = await lockTable(connection, id);
    const user = await verifyCashier(connection, staff);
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

async function guestTable(connection: PoolConnection, code: string, token: unknown) {
  const table = await lockTable(connection, code);
  if (token !== table.session_token) {
    throw new OrderError(403, '桌次已失效，請重新掃碼');
  }
  if (table.status !== 'OCCUPIED') {
    throw new OrderError(409, '請在開桌後、結帳前呼叫服務');
  }
  return table;
}

export function requestService(code: string, input: {
  sessionToken?: string; requestId?: string; kind?: string; note?: string;
}) {
  const { kind, requestId, note = '' } = input;
  if (typeof kind !== 'string' || !['WATER', 'UTENSILS', 'ASSISTANCE', 'CHECKOUT'].includes(kind) ||
      typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(requestId) ||
      typeof note !== 'string' || note.length > 80) {
    throw new OrderError(400, '請選擇服務項目，備註最多 80 字');
  }
  return transaction(async connection => {
    const table = await guestTable(connection, code, input.sessionToken);
    const [existing] = await connection.query<RowDataPacket[]>(
      `SELECT id, kind, note, request_id FROM service_requests WHERE table_id = ? AND session_token = ?
       AND (request_id = ? OR (kind = ? AND status IN ('PENDING','ACCEPTED')))`,
      [table.id, table.session_token, requestId, kind]
    );
    const retry = existing.find(row => row.request_id === requestId);
    if (retry && retry.kind === kind && retry.note === note.trim()) {
      return { table, id: retry.id, created: false };
    }
    if (existing.length) {
      throw new OrderError(409, '本桌已有這項需求或呼叫內容已變更，請確認服務紀錄');
    }
    const [result] = await connection.execute<ResultSetHeader>(
      'INSERT INTO service_requests (table_id,session_token,request_id,kind,note) VALUES (?,?,?,?,?)',
      [table.id, table.session_token, requestId, kind, note.trim()]
    );
    return { table, id: result.insertId, created: true };
  });
}

export function updateRequest(key: string | number, id: number, token: unknown, status: unknown, staff?: StaffSession) {
  if (!Number.isSafeInteger(id) || id < 1 || typeof token !== 'string' || typeof status !== 'string' ||
      (staff ? status !== 'ACCEPTED' && status !== 'COMPLETED' : status !== 'CANCELLED')) {
    throw new OrderError(400, '服務編號或操作無效');
  }
  return transaction(async connection => {
    const table = typeof key === 'string' ? await guestTable(connection, key, token) : await lockTable(connection, key);
    verifySession(table, token);
    const user = staff && await verifyCashier(connection, staff);
    const fields = status === 'ACCEPTED' ? 'accepted_at = NOW(3), accepted_by' : 'finished_at = NOW(3), finished_by';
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

export async function closeRequests(connection: PoolConnection, table: TableRow, cashier?: number) {
  await connection.query(
    `UPDATE service_requests SET status = IF(kind = 'CHECKOUT' AND ? IS NOT NULL, 'COMPLETED', 'CANCELLED'),
            finished_at = NOW(3), finished_by = ?
     WHERE table_id = ? AND session_token = ? AND status IN ('PENDING','ACCEPTED')`,
    [cashier ?? null, cashier ?? null, table.id, table.session_token]
  );
}
