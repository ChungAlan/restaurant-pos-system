import { randomBytes, randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../db.js';

export type Role = 'ADMIN' | 'KITCHEN' | 'CASHIER';

export interface AuthUser {
  id: number;
  username: string;
  displayName: string;
  role: Role;
}

export interface StaffSession {
  id: string;
  user: AuthUser;
  expiresAt: number;
}

export interface AuthRequest extends Request {
  staff?: StaffSession;
}

export const sessionSeconds = 8 * 60 * 60;
export const production = process.env.NODE_ENV === 'production';
const issuer = 'restaurant-pos';

function signingKey() {
  const key = process.env.JWT_SECRET?.trim();
  if (key && key.length >= 32 && key !== 'restaurant_pos_dev_secret_change_in_prod') {
    return key;
  }
  if (production) {
    throw new Error('正式環境必須設定獨立的 JWT_SECRET，至少 32 字元');
  }
  console.warn('未設定獨立的 JWT_SECRET，使用暫時金鑰，重啟後員工需重新登入。');
  return randomBytes(32).toString('hex');
}

const secret = signingKey();

export function isRole(value: unknown): value is Role {
  return value === 'ADMIN' || value === 'KITCHEN' || value === 'CASHIER';
}

export function sessionRoom(id: string) {
  return 'staff-session:' + id;
}

export function cookieName(role: Role) {
  return 'pos_staff_' + role;
}

// 同一瀏覽器可同時展示三個工作台。入口只用於選擇 Cookie，身分仍由簽章和資料庫決定。
export function readStaffCookie(header: string | undefined, role: Role) {
  const prefix = cookieName(role) + '=';
  return header?.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix))?.slice(prefix.length);
}

export async function issueSession(user: AuthUser, revision: number) {
  const id = randomUUID();
  const expiresAt = Math.floor(Date.now() / 1000) + sessionSeconds;
  const token = jwt.sign({ role: user.role, exp: expiresAt }, secret, {
    algorithm: 'HS256', issuer, subject: String(user.id), jwtid: id,
  });
  await pool.query('DELETE FROM staff_sessions WHERE expires_at <= NOW()');
  // bcrypt 比對期間若有人重設密碼或改權限，不可用舊資料建立新工作階段。
  const [created] = await pool.query<ResultSetHeader>(
    `INSERT INTO staff_sessions (id, user_id, expires_at)
     SELECT ?, id, FROM_UNIXTIME(?) FROM users
     WHERE id = ? AND revision = ? AND is_active = 1 FOR SHARE`,
    [id, expiresAt, user.id, revision]
  );
  if (!created.affectedRows) {
    return null;
  }
  return { token, id };
}

export async function verifyStaff(token: unknown): Promise<StaffSession | null> {
  if (typeof token !== 'string' || !token) {
    return null;
  }
  let claims;
  try {
    claims = jwt.verify(token, secret, { algorithms: ['HS256'], issuer });
  } catch {
    return null;
  }
  if (typeof claims === 'string' || !claims.jti || !claims.sub || !claims.exp || !isRole(claims.role)) {
    return null;
  }

  const user = await sessionUser(claims.jti, claims.sub, claims.role);
  if (!user) {
    return null;
  }
  return { id: claims.jti, user, expiresAt: claims.exp };
}

// 結帳時在同一筆交易內取得共享鎖，確保等待桌鎖期間的登出或停權也會生效。
export async function sessionUser(id: string, userId: string | number, role: Role, connection?: PoolConnection) {
  const [rows] = await (connection ?? pool).query<(RowDataPacket & AuthUser)[]>(
    `SELECT u.id, u.username, u.display_name AS displayName, u.role
     FROM staff_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND u.id = ? AND u.role = ? AND u.is_active = 1 AND s.expires_at > NOW()
     ${connection ? 'FOR SHARE' : ''}`,
    [id, userId, role]
  );
  return rows[0];
}

export async function authenticate(req: AuthRequest, res: Response, next: NextFunction) {
  const role = req.get('X-Staff-Role');
  const authorization = req.get('Authorization');
  const token = authorization !== undefined
    ? authorization.match(/^Bearer (\S+)$/i)?.[1]
    : isRole(role) ? readStaffCookie(req.headers.cookie, role) : undefined;
  const staff = await verifyStaff(token);
  const expected = req.get('X-Staff-Session');
  if (!staff || (expected !== undefined && expected !== staff.id)) {
    res.status(401).json({ message: '請重新登入此工作台' });
    return;
  }
  if (role !== undefined && role !== staff.user.role) {
    res.status(403).json({ message: '此帳號沒有該工作台的權限' });
    return;
  }
  req.staff = staff;
  res.set('Cache-Control', 'no-store');
  next();
}

export function requireRole(...allowed: Role[]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.staff) {
      res.status(401).json({ message: '請先登入帳號' });
      return;
    }
    if (!allowed.includes(req.staff.user.role)) {
      res.status(403).json({ message: '此帳號無權執行這項操作' });
      return;
    }
    next();
  };
}
