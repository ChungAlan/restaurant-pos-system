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

// 登入和清除 Cookie 必須使用相同的範圍與安全屬性。
const cookieOptions = {
  httpOnly: true,
  secure: production,
  sameSite: 'strict',
  path: '/',
} as const;

/**
 * 建立員工登入、身分還原及登出路由。
 * @param io 用於中斷已撤銷登入的即時服務
 */
export function createAuthRouter(io: Server) {
  const router = Router(); // 員工認證路由集合。

  /**
   * 撤銷登入紀錄並中斷該工作階段的即時連線。
   * @param id 要撤銷的登入編號
   */
  async function revoke(id: string) {
    await pool.query('DELETE FROM staff_sessions WHERE id = ?', [id]);
    io.in(sessionRoom(id)).disconnectSockets(true);
  }

  // 核對 req 的帳密及入口角色，用 res 設定瀏覽器 Cookie 或傳回 API 憑證。
  router.post('/auth/login', async (req, res) => {
    const { username, password } = req.body ?? {}; // 待驗證的員工帳號和密碼。
    const portal = req.get('X-Staff-Role'); // 瀏覽器所選工作台，程式登入可省略。
    if (typeof username !== 'string' || !username.trim() || username.length > 50 ||
        typeof password !== 'string' || !password || Buffer.byteLength(password) > 72 ||
        (portal !== undefined && !isRole(portal))) {
      res.status(400).json({ message: '請確認登入入口、帳號和密碼格式' });
      return;
    }

    // 包含密碼雜湊和帳號版本的內部資料。
    const [rows] = await pool.query<UserRow[]>(
      `SELECT id, username, password_hash, display_name AS displayName, role, is_active, revision
       FROM users WHERE username = ?`, [username.trim()]
    );
    const [row] = rows; // 符合帳號名稱的唯一員工。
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

    // 只把公開身分欄位交給前端。
    const user: AuthUser = { id: row.id, username: row.username, displayName: row.displayName, role: row.role };
    res.set('Cache-Control', 'no-store');
    if (portal !== undefined) {
      // 同一瀏覽器和角色先前使用的登入。
      const previous = await verifyStaff(readStaffCookie(req.headers.cookie, user.role));
      if (previous) {
        await revoke(previous.id);
      }
    }
    const session = await issueSession(user, row.revision); // 核對帳號版本後產生的新登入。
    if (!session) {
      res.status(401).json({ message: '帳號已變更，請重新登入' });
      return;
    }
    const { token, id } = session; // 分別供授權和分頁辨識使用的憑證與編號。
    if (portal !== undefined) {
      res.cookie(cookieName(user.role), token, { ...cookieOptions, maxAge: sessionSeconds * 1000 });
      res.json({ user, sessionId: id });
      return;
    }
    // 保留非瀏覽器 API 客戶端的 Bearer 登入方式。
    res.json({ user, token });
  });

  // 用 res 回傳 req.staff 內的員工和登入編號，供原工作台還原身分。
  router.get('/auth/me', authenticate, (req: AuthRequest, res) => {
    res.json({ user: req.staff!.user, sessionId: req.staff!.id });
  });

  // 撤銷 req.staff 的登入紀錄，瀏覽器登出時也透過 res 清除對應的 Cookie。
  router.post('/auth/logout', authenticate, async (req: AuthRequest, res) => {
    const staff = req.staff!; // 本次請求實際驗證過的登入紀錄。
    await revoke(staff.id);
    if (!req.get('Authorization')) {
      res.clearCookie(cookieName(staff.user.role), cookieOptions);
    }
    res.sendStatus(204);
  });

  return router;
}
