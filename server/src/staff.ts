import bcrypt from 'bcryptjs';
import type { Router } from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Server } from 'socket.io';
import { audit } from './audit.js';
import { isRole, sessionRoom, sessionUser, type AuthRequest, type StaffSession } from './middleware/auth.js';
import { OrderError, parseId, transaction } from './orders.js';

/**
 * 在員工或管理資料變動前核對管理權限。
 * @param connection 目前寫入交易的連線
 * @param staff 請求中已驗證的登入資料
 */
export async function verifyAdmin(connection: PoolConnection, staff: StaffSession) {
  if (!await sessionUser(staff.id, staff.user.id, 'ADMIN', connection)) {
    throw new OrderError(401, '登入狀態已失效');
  }
  return staff.user.id;
}

/**
 * 驗證名稱、角色和密碼並準備帳號寫入資料。
 * @param body 管理員送出的員工表單
 * @param create 新增時必須提供初始密碼
 */
async function fields(body: Record<string, unknown>, create: boolean) {
  const { displayName, role, password } = body; // 員工顯示名稱、工作職務和待設定密碼。
  if (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 50 || !isRole(role)) {
    throw new OrderError(400, '請確認員工姓名及職務');
  }
  if (password === undefined && !create) {
    return { name: displayName.trim(), role, hash: null };
  }
  if (typeof password !== 'string' || password.trim().length < 8 || Buffer.byteLength(password) > 72) {
    throw new OrderError(400, '密碼至少 8 字，最多 72 位元組');
  }
  return { name: displayName.trim(), role, hash: await bcrypt.hash(password, 12) };
}

/**
 * 提供員工清單、操作紀錄及帳號管理功能。
 * @param router 已限制管理權限的路由
 * @param io 停權或更改身分後用來斷開舊連線的服務
 */
export function registerStaff(router: Router, io: Server) {
  // 用 res 回傳員工清單與稽核紀錄，不包含密碼資料。
  router.get('/admin/staff', async (_req, res) => {
    // 員工狀態與近期管理紀錄的共同快照。
    const result = await transaction(/* 讓帳號狀態與操作紀錄使用同一快照 */ async connection => {
      // 不包含密碼雜湊的員工資料。
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id, username, display_name AS displayName, role, is_active, revision FROM users ORDER BY id'
      );
      // 近期員工及營運操作紀錄。
      const [events] = await connection.query<RowDataPacket[]>(
        `SELECT a.id, a.action, a.target, a.detail, a.created_at, u.username AS actor
         FROM staff_audit a JOIN users u ON a.actor_id = u.id ORDER BY a.id DESC LIMIT 100`
      );
      return { users: rows.map(/* 將啟用欄位轉成前端布林值 */ ({ is_active, ...row }) => ({ ...row, active: Boolean(is_active) })), events };
    }, 'read');
    res.set('Cache-Control', 'no-store').json(result);
  });

  // 核對 req.staff 權限和 req.body 新帳號資料，建立後用 res 回傳員工編號。
  router.post('/admin/staff', async (req: AuthRequest, res) => {
    const username = req.body?.username; // 新增員工的登入帳號。
    if (typeof username !== 'string' || !/^[a-zA-Z0-9_.-]{3,50}$/.test(username)) {
      throw new OrderError(400, '帳號限 3 到 50 個英數字、底線、連字號或點');
    }
    const { name, role, hash } = await fields(req.body, true); // 驗證後的顯示名稱、職務及密碼雜湊。
    // 新增成功的員工編號。
    const id = await transaction(/* 一併寫入帳號及建檔者的異動紀錄 */ async connection => {
      const actor = await verifyAdmin(connection, req.staff!); // 負責建立帳號的管理員。
      // 新帳號的寫入結果。
      const [created] = await connection.execute<ResultSetHeader>(
        'INSERT INTO users (username, display_name, role, password_hash) VALUES (?, ?, ?, ?)',
        [username, name, role, hash]
      );
      await audit(connection, actor, '新增員工', username, name + ' · ' + role);
      return created.insertId;
    });
    res.status(201).json({ id });
  });

  // 依 req 指定的員工和版本修改職務、密碼或啟用狀態，以 res 回報舊登入已撤銷。
  router.patch('/admin/staff/:id', async (req: AuthRequest, res) => {
    const id = parseId(req.params.id); // 要異動的員工編號。
    const { active, revision } = req.body ?? {}; // 啟用狀態及畫面所見帳號版本。
    if (typeof active !== 'boolean' || !Number.isSafeInteger(revision)) {
      throw new OrderError(400, '請確認員工狀態與版本');
    }
    if (req.staff!.user.id === id) {
      throw new OrderError(409, '不能異動自己的管理帳號');
    }
    // 編輯後的名稱、角色及選填的新密碼雜湊。
    const { name, role, hash } = await fields(req.body, false);
    // 提交帳號異動後需要斷開的舊登入。
    const sessions = await transaction(/* 鎖定後核對版本並撤銷舊登入 */ async connection => {
      const actor = await verifyAdmin(connection, req.staff!); // 執行異動的管理員。
      // 用來核對原職務及編輯版本的員工資料。
      const [[row]] = await connection.query<RowDataPacket[]>(
        'SELECT username, role, revision FROM users WHERE id = ? FOR UPDATE', [id]
      );
      if (!row || row.revision !== revision) {
        throw new OrderError(409, '員工資料已變更，請重新確認');
      }
      if (row.role === 'CASHIER' && (!active || role !== row.role)) {
        // 避免在收銀員尚未交班時中斷帳務的檢查。
        const [shifts] = await connection.query<RowDataPacket[]>(
          'SELECT id FROM cashier_shifts WHERE active_cashier = ?', [id]
        );
        if (shifts.length) {
          throw new OrderError(409, '請先完成交班再停用或調職');
        }
      }
      await connection.execute(
        `UPDATE users SET display_name = ?, role = ?, is_active = ?, password_hash = COALESCE(?, password_hash),
         revision = revision + 1 WHERE id = ?`, [name, role, active, hash, id]
      );
      // 需要撤銷的工作階段編號。
      const [ids] = await connection.query<RowDataPacket[]>('SELECT id FROM staff_sessions WHERE user_id = ? FOR UPDATE', [id]);
      await connection.execute('DELETE FROM staff_sessions WHERE user_id = ?', [id]);
      const changes = [name, role, active ? '啟用' : '停用']; // 供操作紀錄查核的欄位變化摘要。
      if (hash) {
        changes.push('重設密碼');
      }
      await audit(connection, actor, '異動員工', row.username, changes.join(' · '));
      return ids;
    });
    // 逐一結束已撤銷登入的即時連線。
    for (const session of sessions) {
      io.in(sessionRoom(session.id)).disconnectSockets(true);
    }
    res.json({ message: '員工資料已更新，原登入已撤銷' });
  });
}
