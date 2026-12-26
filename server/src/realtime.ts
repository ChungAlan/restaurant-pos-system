import type { RowDataPacket } from 'mysql2/promise';
import type { Server, Socket } from 'socket.io';
import { pool } from './db.js';
import { isRole, readStaffCookie, sessionRoom, verifyStaff, type StaffSession } from './middleware/auth.js';
import { stations, tableRoom, type Station } from './orders.js';

type StaffRoom = 'pos' | 'kitchen' | 'reports' | `kitchen:${Station}`;

const kitchenRooms = new Set(['kitchen', ...stations.map(station => 'kitchen:' + station)]);

export function orderRooms(items: { station: Station }[]): StaffRoom[] {
  const rooms = new Set<StaffRoom>(['kitchen', 'pos']);
  for (const item of items) {
    rooms.add(`kitchen:${item.station}`);
  }
  return [...rooms];
}

function mayJoin(staff: StaffSession, room: string) {
  return (room === 'pos' && staff.user.role === 'CASHIER') ||
    (kitchenRooms.has(room) && staff.user.role === 'KITCHEN');
}

async function authenticateSocket(socket: Socket) {
  const auth = socket.handshake.auth;
  if (auth.token !== undefined || auth.role !== undefined) {
    const token = auth.token !== undefined ? auth.token :
      isRole(auth.role) ? readStaffCookie(socket.handshake.headers.cookie, auth.role) : undefined;
    const staff = await verifyStaff(token);
    if (!staff || (auth.role !== undefined && auth.role !== staff.user.role) ||
        (auth.sessionId !== undefined && auth.sessionId !== staff.id)) {
      return false;
    }
    socket.data.staff = staff;
    return true;
  }

  const { tableCode, sessionToken } = auth;
  if (typeof tableCode !== 'string' || typeof sessionToken !== 'string' || !sessionToken) {
    return false;
  }
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT id, session_token FROM dining_tables WHERE table_code = ?', [tableCode]
  );
  const [table] = rows;
  if (!table || table.session_token !== sessionToken) {
    return false;
  }
  socket.data.guest = { tableCode, sessionToken, room: tableRoom(table.id, sessionToken) };
  return true;
}

export function registerRealtime(io: Server) {
  io.use(async (socket, next) => {
    try {
      if (await authenticateSocket(socket)) {
        next();
        return;
      }
      next(Object.assign(new Error('登入已失效或桌次無效'), { data: { status: 401 } }));
    } catch (error) {
      console.error('Socket authentication failed:', error);
      next(new Error('暫時無法確認身分'));
    }
  });

  io.on('connection', (socket) => {
    const staff: StaffSession | undefined = socket.data.staff;
    const guest = socket.data.guest;
    if (guest) {
      // 即使客戶端尚未送出訂閱確認，清桌也須立刻中斷該桌次的連線。
      socket.join(guest.room);
    }
    if (staff) {
      socket.join(sessionRoom(staff.id));
      if (staff.user.role === 'ADMIN') {
        socket.join('reports');
      }
      const timer = setTimeout(() => socket.disconnect(true), staff.expiresAt * 1000 - Date.now());
      socket.once('disconnect', () => clearTimeout(timer));
    }

    socket.on('join_room', async (room: unknown, acknowledge) => {
      const allowed = !!staff && typeof room === 'string' && mayJoin(staff, room);
      if (allowed) {
        // 工作站是同一個廚房帳號的互斥看板，換站保留登入連線。
        for (const current of socket.rooms) {
          if (current !== room && kitchenRooms.has(current)) {
            void socket.leave(current);
          }
        }
        await socket.join(room);
      }
      if (typeof acknowledge === 'function') {
        acknowledge(allowed);
      }
    });

    socket.on('join_table', (input, acknowledge) => {
      const allowed = !!guest && guest.tableCode === input?.tableCode && guest.sessionToken === input?.sessionToken;
      if (typeof acknowledge === 'function') {
        acknowledge(allowed);
      }
    });
  });
}

// 一次查詢核對所有收件人的有效登入，避免既有連線在停權或換職務後繼續取得訂單。
export async function notifyStaff(io: Server, rooms: StaffRoom[], event: string, payload: unknown) {
  try {
    const sockets = await io.local.in(rooms).fetchSockets();
    if (!sockets.length) {
      return;
    }
    const ids = [...new Set(sockets.map((socket) => socket.data.staff.id))];
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT s.id, u.role FROM staff_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id IN (?) AND s.expires_at > NOW() AND u.is_active = 1`, [ids]
    );
    const valid = new Map(rows.map((row) => [row.id, row.role]));
    for (const socket of sockets) {
      const staff: StaffSession = socket.data.staff;
      if (valid.get(staff.id) !== staff.user.role || staff.expiresAt * 1000 <= Date.now()) {
        socket.disconnect(true);
        continue;
      }
      const room = rooms.find(candidate => socket.rooms.has(candidate));
      if (room) {
        socket.emit(event, typeof payload === 'function' ? payload(room) : payload);
      }
    }
  } catch (error) {
    // 資料庫交易已提交。通知失敗時由重連或手動刷新同步，不讓前端重做寫入。
    console.error('Staff notification failed:', error);
  }
}
