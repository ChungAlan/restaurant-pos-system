import { randomBytes } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import type { Server } from 'socket.io';
import type { StaffSession } from './middleware/auth.js';
import { lockTable, maxAmountCents, cents, OrderError, tableRoom, transaction, unpaidStatuses, type Station } from './orders.js';
import { notifyStaff, orderRooms } from './realtime.js';
import { verifyCashier, verifySession } from './service.js';

interface Transfer {
  destinationId: number;
  sessionToken: string;
  destinationToken: string;
  mode: 'MOVE' | 'MERGE';
  orderIds: number[];
  sourceCount: number | null;
  destinationCount: number | null;
  guestCount: number;
}

/**
 * 核對雙方桌況與帳單後移桌或併桌，提交後讓兩桌舊碼失效。
 * @param io 通知顧客及工作站的即時服務
 * @param staff 外場操作人員
 * @param sourceId 原桌編號
 * @param input 目標桌、兩桌憑證、人數及預期訂單範圍
 */
export async function transfer(io: Server, staff: StaffSession, sourceId: number, input: Transfer) {
  // 目標桌、調整後人數、預期訂單編號及操作模式。
  const { destinationId, guestCount, orderIds, mode } = input;
  if (![sourceId, destinationId].every(/* 確認來源桌和目標桌的編號都是安全正整數 */ id => Number.isSafeInteger(id) && id > 0) || sourceId === destinationId ||
      !Array.isArray(orderIds) || !orderIds.every(Number.isSafeInteger) || !['MOVE', 'MERGE'].includes(mode)) {
    throw new OrderError(400, '請選擇不同的桌位及操作');
  }
  // 提交後供兩桌斷線與工作站更新使用的資料。
  const { source, target, lines } = await transaction(/* 以相同鎖定順序處理兩桌並一次完成移轉 */ async connection => {
    // 兩桌一律先鎖較小的編號，避免相反方向的移桌互相等待。
    const a = await lockTable(connection, Math.min(sourceId, destinationId));
    const b = await lockTable(connection, Math.max(sourceId, destinationId)); // 再鎖編號較大的桌子。
    const [source, target] = a.id === sourceId ? [a, b] : [b, a]; // 依原始操作方向區分來源和目的桌。
    await verifyCashier(connection, staff);
    verifySession(source, input.sessionToken);
    verifySession(target, input.destinationToken);
    if (source.status !== 'OCCUPIED' || target.status !== (mode === 'MOVE' ? 'AVAILABLE' : 'OCCUPIED')) {
      throw new OrderError(409, '桌況已變更，請重新選擇');
    }
    // 只涵蓋兩桌本次用餐紀錄的查詢條件。
    const where = '((table_id = ? AND session_token = ?) OR (table_id = ? AND session_token = ?))';
    // 兩組桌子編號與原憑證，對應查詢參數順序。
    const pair = [sourceId, source.session_token, destinationId, target.session_token];
    // 用來核對舊人數及開桌時間的紀錄。
    const [visits] = await connection.query<RowDataPacket[]>(
      `SELECT table_id, guest_count, opened_at FROM dining_visits WHERE ${where} ORDER BY opened_at`, pair
    );
    /**
     * 查找指定桌次目前已登記的人數。
     * @param id 要核對的桌子編號
     */
    const count = (id: number) => visits.find(/* 依桌子編號查找原用餐紀錄 */ v => v.table_id === id)?.guest_count ?? null;
    // 兩桌待結清的實際帳單清單。
    const [orders] = await connection.query<RowDataPacket[]>(
      `SELECT id, total_amount FROM orders WHERE ${where} AND status IN (?) ORDER BY id FOR UPDATE`,
      [...pair, unpaidStatuses]
    );
    // 畫面送來的預期訂單，排序後逐一比對。
    const ids = [...orderIds].sort(/* 按編號由小到大排列 */ (x, y) => x - y);
    if (orders.length !== ids.length || orders.some(/* 檢查是否有其他人同時加點或取消 */ (row, index) => row.id !== ids[index]) ||
        input.sourceCount !== count(sourceId) || input.destinationCount !== count(destinationId)) {
      throw new OrderError(409, '桌次人數或訂單已改變，請重新確認');
    }
    if (!Number.isSafeInteger(guestCount) || guestCount < 1 || guestCount > target.capacity ||
        guestCount < (input.sourceCount ?? 0) + (input.destinationCount ?? 0) ||
        orders.reduce(/* 確認合併金額沒有超過可收款上限 */ (sum, row) => sum + cents(row.total_amount), 0) > maxAmountCents) {
      throw new OrderError(400, '人數不足、超過目標桌容量或合併帳單超出上限');
    }
    const token = randomBytes(24).toString('hex'); // 移桌後目的桌使用的新用餐憑證。
    // 需要更新出餐桌號的工作站。
    const [lines] = orders.length ? await connection.query<(RowDataPacket & { station: Station })[]>(
      'SELECT DISTINCT station FROM order_items WHERE order_id IN (?)', [ids]
    ) : [[]];
    await connection.query(`UPDATE dining_visits SET closed_at = NOW() WHERE ${where}`, pair);
    await connection.query(
      `INSERT INTO dining_visits (table_id, session_token, guest_count, opened_at, opened_by)
       VALUES (?, ?, ?, ?, ?)`, [destinationId, token, guestCount, visits[0]?.opened_at ?? null, staff.user.id]
    );
    // 將訂單和服務要求一起移交給新桌次。
    for (const name of ['orders', 'service_requests']) {
      await connection.query(`UPDATE ${name} SET table_id = ?, session_token = ? WHERE ${where}`, [destinationId, token, ...pair]);
    }
    await connection.query("UPDATE dining_tables SET status='AVAILABLE', session_token=? WHERE id=?",
      [randomBytes(24).toString('hex'), source.id]);
    await connection.query("UPDATE dining_tables SET status='OCCUPIED', session_token=? WHERE id=?", [token, target.id]);
    return { source, target, lines };
  });
  // 逐一通知兩桌仍停留在舊畫面的顧客。
  for (const table of [source, target]) {
    const room = tableRoom(table.id, table.session_token); // 原憑證所屬頻道，只斷開舊工作階段。
    io.to(room).emit('session_reset', { message: '桌位已調整，請向外場索取新桌的點餐碼並重新掃描。' });
    io.in(room).disconnectSockets(true);
  }
  void notifyStaff(io, orderRooms(lines), 'order_status_updated', { tableId: target.id, moved: true });
}
