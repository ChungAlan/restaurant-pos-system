import type { RowDataPacket } from 'mysql2/promise';
import type { Server, Socket } from 'socket.io';
import { pool } from './db.js';
import { isRole, readStaffCookie, sessionRoom, verifyStaff, type StaffSession } from './middleware/auth.js';
import { stations, tableRoom, type Station } from './orders.js';

type StaffRoom = 'pos' | 'kitchen' | 'reports' | `kitchen:${Station}` | `cashier:${number}`;

// 全廚房與各工作站互斥的訂閱頻道。
const kitchenRooms = new Set(['kitchen', ...stations.map(/* 組成分站的頻道名稱 */ station => 'kitchen:' + station)]);

/**
 * 用已驗證的員工編號建立個人帳務頻道，讓同帳號的不同裝置共用。
 * @param cashierId 收銀員的使用者編號
 */
function cashierRoom(cashierId: number): StaffRoom {
  return `cashier:${cashierId}`;
}

/**
 * 交易提交後通知收銀員重讀帳務，事件本身不攜帶金額或收據。
 * @param io 共用的 Socket.IO 伺服器
 * @param cashierId 執行開班、收款、退款或交班的收銀員編號
 */
export function notifyFinance(io: Server, cashierId: number) {
  void notifyStaff(io, [cashierRoom(cashierId)], 'finance_updated', null);
}

/**
 * 整理需要收到訂單異動的廚房、外場和相關工作站。
 * @param items 帶有工作站的訂單明細
 */
export function orderRooms(items: { station: Station }[]): StaffRoom[] {
  const rooms = new Set<StaffRoom>(['kitchen', 'pos']); // 全廚房和外場必須接收，工作站另依品項加入。
  // 同一工作站多個品項只需通知一次。
  for (const item of items) {
    rooms.add(`kitchen:${item.station}`);
  }
  return [...rooms];
}

/**
 * 判斷員工是否可主動訂閱指定頻道。
 * @param staff 通過握手驗證的登入身分
 * @param room 客戶端要求加入的頻道
 */
function mayJoin(staff: StaffSession, room: string) {
  return (room === 'pos' && staff.user.role === 'CASHIER') ||
    (kitchenRooms.has(room) && staff.user.role === 'KITCHEN');
}

/**
 * 握手時驗證員工登入或桌次憑證，在連線保存確認過的身分。
 * @param socket 準備連入的 Socket.IO 連線
 */
async function authenticateSocket(socket: Socket) {
  const auth = socket.handshake.auth; // 客戶端握手時提交的身分資料。
  if (auth.token !== undefined || auth.role !== undefined) {
    // 員工明確提供的憑證或相應職務的 Cookie。
    const token = auth.token !== undefined ? auth.token :
      isRole(auth.role) ? readStaffCookie(socket.handshake.headers.cookie, auth.role) : undefined;
    const staff = await verifyStaff(token); // 經後端驗證的員工登入資料。
    if (!staff || (auth.role !== undefined && auth.role !== staff.user.role) ||
        (auth.sessionId !== undefined && auth.sessionId !== staff.id)) {
      return false;
    }
    socket.data.staff = staff;
    return true;
  }

  const { tableCode, sessionToken } = auth; // 顧客掃描 QR Code 時取得的桌號和憑證。
  if (typeof tableCode !== 'string' || typeof sessionToken !== 'string' || !sessionToken) {
    return false;
  }
  // 核對本次桌次憑證的資料庫結果。
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT id, session_token FROM dining_tables WHERE table_code = ?', [tableCode]
  );
  const [table] = rows; // 要加入顧客頻道的有效桌次。
  if (!table || table.session_token !== sessionToken) {
    return false;
  }
  socket.data.guest = { tableCode, sessionToken, room: tableRoom(table.id, sessionToken) };
  return true;
}

/**
 * 設定握手驗證、頻道訂閱、逾時斷線與桌次確認。
 * @param io 共用的 Socket.IO 伺服器
 */
export function registerRealtime(io: Server) {
  // 驗證 socket 握手資料，以 next 放行或回傳身分及連線錯誤。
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

  // 依 socket 上已驗證的員工或桌次身分設定可接收的事件。
  io.on('connection', (socket) => {
    const staff: StaffSession | undefined = socket.data.staff; // 握手時已核實的員工工作階段。
    const guest = socket.data.guest; // 已驗證的桌號和用餐頻道。
    if (guest) {
      // 即使客戶端尚未送出訂閱確認，清桌也須立刻中斷該桌次的連線。
      socket.join(guest.room);
    }
    if (staff) {
      socket.join(sessionRoom(staff.id));
      if (staff.user.role === 'ADMIN') {
        socket.join('reports');
      }
      // 班次通知只發給同一收銀員的裝置，客戶端無法指定其他員工的頻道。
      if (staff.user.role === 'CASHIER') {
        socket.join(cashierRoom(staff.user.id));
      }
      // 員工憑證到期時強制結束長連線。
      const timer = setTimeout(/* 憑證過期後中斷連線 */ () => socket.disconnect(true), staff.expiresAt * 1000 - Date.now());
      // 提前斷線時取消到期計時器。
      socket.once('disconnect', () => clearTimeout(timer));
    }

    // 檢查員工是否可訂閱 room，再以 acknowledge 回覆結果。
    socket.on('join_room', async (room: unknown, acknowledge) => {
      // 只有角色相符的員工可以加入指定工作台。
      const allowed = !!staff && typeof room === 'string' && mayJoin(staff, room);
      if (allowed) {
        // 換站時保留登入連線，移除同一裝置先前訂閱的其他廚房頻道。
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

    // 核對 input 所帶的桌號和用餐憑證，以 acknowledge 回覆是否符合原握手身分。
    socket.on('join_table', (input, acknowledge) => {
      // 只確認與握手資料完全相同的桌次。
      const allowed = !!guest && guest.tableCode === input?.tableCode && guest.sessionToken === input?.sessionToken;
      if (typeof acknowledge === 'function') {
        acknowledge(allowed);
      }
    });
  });
}

/**
 * 批次核對員工登入後通知符合資格的連線。
 * 遇到停權或職務變更就斷開舊連線，避免訂單傳給已失去權限的人員。
 * @param io 即時服務實例
 * @param rooms 本次事件的目標員工頻道
 * @param event 前端監聽的事件名稱
 * @param payload 共用內容或依工作站產生內容的函式
 */
export async function notifyStaff(io: Server, rooms: StaffRoom[], event: string, payload: unknown) {
  try {
    const sockets = await io.local.in(rooms).fetchSockets(); // 目前在目標頻道中的本機連線。
    if (!sockets.length) {
      return;
    }
    // 跨裝置去重後需要核對的登入編號。
    const ids = [...new Set(sockets.map(/* 取出各連線綁定的登入編號 */ (socket) => socket.data.staff.id))];
    // 尚未過期且帳號仍啟用的工作階段。
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT s.id, u.role FROM staff_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id IN (?) AND s.expires_at > NOW() AND u.is_active = 1`, [ids]
    );
    // 由登入編號反查目前有效職務。
    const valid = new Map(rows.map(/* 建立登入編號與目前角色的對照 */ (row) => [row.id, row.role]));
    // 逐一排除停權、過期或已換職務的連線。
    for (const socket of sockets) {
      const staff: StaffSession = socket.data.staff; // 該連線握手時保存的員工身分。
      if (valid.get(staff.id) !== staff.user.role || staff.expiresAt * 1000 <= Date.now()) {
        socket.disconnect(true);
        continue;
      }
      // 用第一個符合的頻道決定通知內容，避免重複傳送。
      const room = rooms.find(/* 核對該員工實際訂閱的頻道 */ candidate => socket.rooms.has(candidate));
      if (room) {
        socket.emit(event, typeof payload === 'function' ? payload(room) : payload);
      }
    }
  } catch (error) {
    // 資料庫交易已提交。通知失敗時由重連或手動刷新同步，不讓前端重做寫入。
    console.error('Staff notification failed:', error);
  }
}
