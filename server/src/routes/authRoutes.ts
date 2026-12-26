import { Router } from 'express';
import bcrypt from 'bcryptjs';
import type { RowDataPacket } from 'mysql2';
import type { Server } from 'socket.io';
import { pool } from '../db.js';
import {
  authenticate, cookieName, isRole, issueSession, production, readStaffCookie,
  sessionRoom, sessionSeconds, verifyStaff, type AuthRequest, type AuthUser,
} from '../middleware/auth.js';

interface UserRow extends RowDataPacket, AuthUser {
  password_hash: string;
  is_active: number;
  revision: number;
}

const cookieOptions = {
  httpOnly: true,
  secure: production,
  sameSite: 'strict',
  path: '/',
} as const;

export function createAuthRouter(io: Server) {
  const router = Router();

  async function revoke(id: string) {
    await pool.query('DELETE FROM staff_sessions WHERE id = ?', [id]);
    io.in(sessionRoom(id)).disconnectSockets(true);
  }

  router.post('/auth/login', async (req, res) => {
    const { username, password } = req.body ?? {};
    const portal = req.get('X-Staff-Role');
    if (typeof username !== 'string' || !username.trim() || username.length > 50 ||
        typeof password !== 'string' || !password || Buffer.byteLength(password) > 72 ||
        (portal !== undefined && !isRole(portal))) {
      res.status(400).json({ message: '請確認登入入口、帳號和密碼格式' });
      return;
    }

    const [rows] = await pool.query<UserRow[]>(
      `SELECT id, username, password_hash, display_name AS displayName, role, is_active, revision
       FROM users WHERE username = ?`, [username.trim()]
    );
    const [row] = rows;
    // 正式部署前需更換示範帳號的短密碼。
    if (!row || row.is_active !== 1 || (production && password.length < 8) ||
        !await bcrypt.compare(password, row.password_hash)) {
      res.status(401).json({ message: '帳號或密碼錯誤，或帳號已停用' });
      return;
    }
    if (portal !== undefined && portal !== row.role) {
      res.status(403).json({ message: '此帳號沒有該工作台的權限' });
      return;
    }

    const user: AuthUser = { id: row.id, username: row.username, displayName: row.displayName, role: row.role };
    res.set('Cache-Control', 'no-store');
    if (portal !== undefined) {
      const previous = await verifyStaff(readStaffCookie(req.headers.cookie, user.role));
      if (previous) {
        await revoke(previous.id);
      }
    }
    const session = await issueSession(user, row.revision);
    if (!session) {
      res.status(401).json({ message: '帳號已變更，請重新登入' });
      return;
    }
    const { token, id } = session;
    if (portal !== undefined) {
      res.cookie(cookieName(user.role), token, { ...cookieOptions, maxAge: sessionSeconds * 1000 });
      res.json({ user, sessionId: id });
      return;
    }
    // 保留非瀏覽器 API 客戶端的 Bearer 登入方式。
    res.json({ user, token });
  });

  router.get('/auth/me', authenticate, (req: AuthRequest, res) => {
    res.json({ user: req.staff!.user, sessionId: req.staff!.id });
  });

  router.post('/auth/logout', authenticate, async (req: AuthRequest, res) => {
    const staff = req.staff!;
    await revoke(staff.id);
    if (!req.get('Authorization')) {
      res.clearCookie(cookieName(staff.user.role), cookieOptions);
    }
    res.sendStatus(204);
  });

  return router;
}
