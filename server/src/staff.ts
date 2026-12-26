import bcrypt from 'bcryptjs';
import type { Router } from 'express';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Server } from 'socket.io';
import { audit } from './audit.js';
import { isRole, sessionRoom, sessionUser, type AuthRequest, type StaffSession } from './middleware/auth.js';
import { OrderError, transaction } from './orders.js';

export async function verifyAdmin(connection: PoolConnection, staff: StaffSession) {
  if (!await sessionUser(staff.id, staff.user.id, 'ADMIN', connection)) {
    throw new OrderError(401, '登入狀態已失效');
  }
  return staff.user.id;
}

async function fields(body: Record<string, unknown>, create: boolean) {
  const { displayName, role, password } = body;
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

export function registerStaff(router: Router, io: Server) {
  router.get('/admin/staff', async (_req, res) => {
    const result = await transaction(async connection => {
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id, username, display_name AS displayName, role, is_active, revision FROM users ORDER BY id'
      );
      const [events] = await connection.query<RowDataPacket[]>(
        `SELECT a.id, a.action, a.target, a.detail, a.created_at, u.username AS actor
         FROM staff_audit a JOIN users u ON a.actor_id = u.id ORDER BY a.id DESC LIMIT 100`
      );
      return { users: rows.map(({ is_active, ...row }) => ({ ...row, active: Boolean(is_active) })), events };
    }, 'read');
    res.set('Cache-Control', 'no-store').json(result);
  });

  router.post('/admin/staff', async (req: AuthRequest, res) => {
    const username = req.body?.username;
    if (typeof username !== 'string' || !/^[a-zA-Z0-9_.-]{3,50}$/.test(username)) {
      throw new OrderError(400, '帳號限 3 到 50 個英數字、底線、連字號或點');
    }
    const { name, role, hash } = await fields(req.body, true);
    const id = await transaction(async connection => {
      const actor = await verifyAdmin(connection, req.staff!);
      const [created] = await connection.execute<ResultSetHeader>(
        'INSERT INTO users (username, display_name, role, password_hash) VALUES (?, ?, ?, ?)',
        [username, name, role, hash]
      );
      await audit(connection, actor, '新增員工', username, name + ' · ' + role);
      return created.insertId;
    });
    res.status(201).json({ id });
  });

  router.patch('/admin/staff/:id', async (req: AuthRequest, res) => {
    const id = Number(req.params.id);
    const { active, revision } = req.body ?? {};
    if (!Number.isSafeInteger(id) || id <= 0 || typeof active !== 'boolean' || !Number.isSafeInteger(revision)) {
      throw new OrderError(400, '請確認員工狀態與版本');
    }
    if (req.staff!.user.id === id) {
      throw new OrderError(409, '不能異動自己的管理帳號');
    }
    const { name, role, hash } = await fields(req.body, false);
    const sessions = await transaction(async connection => {
      const actor = await verifyAdmin(connection, req.staff!);
      const [[row]] = await connection.query<RowDataPacket[]>(
        'SELECT username, role, revision FROM users WHERE id = ? FOR UPDATE', [id]
      );
      if (!row || row.revision !== revision) {
        throw new OrderError(409, '員工資料已變更，請重新確認');
      }
      if (row.role === 'CASHIER' && (!active || role !== row.role)) {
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
      const [ids] = await connection.query<RowDataPacket[]>('SELECT id FROM staff_sessions WHERE user_id = ? FOR UPDATE', [id]);
      await connection.execute('DELETE FROM staff_sessions WHERE user_id = ?', [id]);
      const changes = [name, role, active ? '啟用' : '停用'];
      if (hash) {
        changes.push('重設密碼');
      }
      await audit(connection, actor, '異動員工', row.username, changes.join(' · '));
      return ids;
    });
    for (const session of sessions) {
      io.in(sessionRoom(session.id)).disconnectSockets(true);
    }
    res.json({ message: '員工資料已更新，原登入已撤銷' });
  });
}
