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

export async function transfer(io: Server, staff: StaffSession, sourceId: number, input: Transfer) {
  const { destinationId, guestCount, orderIds, mode } = input;
  if (![sourceId, destinationId].every(id => Number.isSafeInteger(id) && id > 0) || sourceId === destinationId ||
      !Array.isArray(orderIds) || !orderIds.every(Number.isSafeInteger) || !['MOVE', 'MERGE'].includes(mode)) {
    throw new OrderError(400, '請選擇不同的桌位及操作');
  }
  const { source, target, lines } = await transaction(async connection => {
    // 相反方向的移桌也用相同順序鎖定，兩桌加點與結帳會等候這次交易。
    const a = await lockTable(connection, Math.min(sourceId, destinationId));
    const b = await lockTable(connection, Math.max(sourceId, destinationId));
    const [source, target] = a.id === sourceId ? [a, b] : [b, a];
    await verifyCashier(connection, staff);
    verifySession(source, input.sessionToken);
    verifySession(target, input.destinationToken);
    if (source.status !== 'OCCUPIED' || target.status !== (mode === 'MOVE' ? 'AVAILABLE' : 'OCCUPIED')) {
      throw new OrderError(409, '桌況已變更，請重新選擇');
    }
    const where = '((table_id = ? AND session_token = ?) OR (table_id = ? AND session_token = ?))';
    const pair = [sourceId, source.session_token, destinationId, target.session_token];
    const [visits] = await connection.query<RowDataPacket[]>(
      `SELECT table_id, guest_count, opened_at FROM dining_visits WHERE ${where} ORDER BY opened_at`, pair
    );
    const count = (id: number) => visits.find(v => v.table_id === id)?.guest_count ?? null;
    const [orders] = await connection.query<RowDataPacket[]>(
      `SELECT id, total_amount FROM orders WHERE ${where} AND status IN (?) ORDER BY id FOR UPDATE`,
      [...pair, unpaidStatuses]
    );
    const ids = [...orderIds].sort((x, y) => x - y);
    if (orders.length !== ids.length || orders.some((row, index) => row.id !== ids[index]) ||
        input.sourceCount !== count(sourceId) || input.destinationCount !== count(destinationId)) {
      throw new OrderError(409, '桌次人數或訂單已改變，請重新確認');
    }
    if (!Number.isSafeInteger(guestCount) || guestCount < 1 || guestCount > target.capacity ||
        guestCount < (input.sourceCount ?? 0) + (input.destinationCount ?? 0) ||
        orders.reduce((sum, row) => sum + cents(row.total_amount), 0) > maxAmountCents) {
      throw new OrderError(400, '人數不足、超過目標桌容量或合併帳單超出上限');
    }
    const token = randomBytes(24).toString('hex');
    const [lines] = orders.length ? await connection.query<(RowDataPacket & { station: Station })[]>(
      'SELECT DISTINCT station FROM order_items WHERE order_id IN (?)', [ids]
    ) : [[]];
    await connection.query(`UPDATE dining_visits SET closed_at = NOW() WHERE ${where}`, pair);
    await connection.query(
      `INSERT INTO dining_visits (table_id, session_token, guest_count, opened_at, opened_by)
       VALUES (?, ?, ?, ?, ?)`, [destinationId, token, guestCount, visits[0]?.opened_at ?? null, staff.user.id]
    );
    for (const name of ['orders', 'service_requests']) {
      await connection.query(`UPDATE ${name} SET table_id = ?, session_token = ? WHERE ${where}`, [destinationId, token, ...pair]);
    }
    await connection.query("UPDATE dining_tables SET status='AVAILABLE', session_token=? WHERE id=?",
      [randomBytes(24).toString('hex'), source.id]);
    await connection.query("UPDATE dining_tables SET status='OCCUPIED', session_token=? WHERE id=?", [token, target.id]);
    return { source, target, lines };
  });
  for (const table of [source, target]) {
    const room = tableRoom(table.id, table.session_token);
    io.to(room).emit('session_reset', { message: '桌位已調整，請向外場索取新桌的點餐碼並重新掃描。' });
    io.in(room).disconnectSockets(true);
  }
  void notifyStaff(io, orderRooms(lines), 'order_status_updated', { tableId: target.id, moved: true });
}
