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

export const sessionSeconds = 8 * 60 * 60; // 每次員工登入有效八小時，以秒計算。
export const production = process.env.NODE_ENV === 'production'; // 正式環境套用的安全設定開關。
const issuer = 'restaurant-pos'; // 簽發與驗證時共同核對的發行者。

/** 選取伺服器簽章金鑰，正式環境缺少有效金鑰時拒絕啟動。 */
function signingKey() {
  const key = process.env.JWT_SECRET?.trim(); // 移除首尾空白的環境設定金鑰。
  if (key && key.length >= 32 && key !== 'restaurant_pos_dev_secret_change_in_prod') {
    return key;
  }
  if (production) {
    throw new Error('正式環境必須設定獨立的 JWT_SECRET，至少 32 字元');
  }
  console.warn('未設定獨立的 JWT_SECRET，使用暫時金鑰，重啟後員工需重新登入。');
  return randomBytes(32).toString('hex');
}

const secret = signingKey(); // 本次伺服器啟動後共用的簽章金鑰。

/**
 * 判斷是否為有效的工作台角色。
 * @param value 尚未驗證的角色值
 */
export function isRole(value: unknown): value is Role {
  return value === 'ADMIN' || value === 'KITCHEN' || value === 'CASHIER';
}

/**
 * 組成單次登入專用的即時頻道名稱。
 * @param id 登入工作階段編號
 */
export function sessionRoom(id: string) {
  return 'staff-session:' + id;
}

/**
 * 取得指定角色的登入 Cookie 名稱。
 * @param role 工作台角色
 */
export function cookieName(role: Role) {
  return 'pos_staff_' + role;
}

/**
 * 從瀏覽器傳回的多個 Cookie 中讀取指定角色憑證。
 * 同一瀏覽器可同時展示三個工作台。入口只用於選擇 Cookie，身分仍由簽章和資料庫決定。
 * @param header 原始 Cookie 標頭
 * @param role 要驗證的工作台角色
 */
export function readStaffCookie(header: string | undefined, role: Role) {
  const prefix = cookieName(role) + '='; // 避免混用其他職務登入的完整 Cookie 前綴。
  return header?.split(';').map(/* 去除分隔符號旁的空白 */ (part) => part.trim()).find(/* 只比對本次要求的角色 */ (part) => part.startsWith(prefix))?.slice(prefix.length);
}

/**
 * 簽發員工憑證，建立登入紀錄前核對帳號版本和啟用狀態。
 * @param user 已核對密碼的員工
 * @param revision 驗證密碼時的帳號版本
 */
export async function issueSession(user: AuthUser, revision: number) {
  const id = randomUUID(); // 可在登出或停權時撤銷的登入編號。
  const expiresAt = Math.floor(Date.now() / 1000) + sessionSeconds; // 單位為 Unix 秒的登入到期時間。
  // 帶有角色、期限及登入識別資料的簽章憑證。
  const token = jwt.sign({ role: user.role, exp: expiresAt }, secret, {
    algorithm: 'HS256', issuer, subject: String(user.id), jwtid: id,
  });
  await pool.query('DELETE FROM staff_sessions WHERE expires_at <= NOW()');
  // 密碼比對期間若有人重設密碼或改權限，版本條件會讓新增登入的筆數為零。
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

/**
 * 檢查簽章、發行者與登入紀錄，已停權或撤銷時不授權。
 * @param token 來自 API 或即時連線的登入憑證
 */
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

  // 憑證與伺服器登入紀錄交叉核對後的身分。
  const user = await sessionUser(claims.jti, claims.sub, claims.role);
  if (!user) {
    return null;
  }
  return { id: claims.jti, user, expiresAt: claims.exp };
}

/**
 * 查詢仍有效且身分相符的登入人員。
 * 結帳時在同一筆交易內取得共享鎖，確保等待桌鎖期間的登出或停權也會生效。
 * @param id 工作階段編號
 * @param userId 員工編號
 * @param role 原先登入的角色
 * @param connection 可選的交易連線，未提供時使用連線池
 */
export async function sessionUser(id: string, userId: string | number, role: Role, connection?: PoolConnection) {
  // 符合人員、職務、有效期限及啟用狀態的資料。
  const [rows] = await (connection ?? pool).query<(RowDataPacket & AuthUser)[]>(
    `SELECT u.id, u.username, u.display_name AS displayName, u.role
     FROM staff_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND u.id = ? AND u.role = ? AND u.is_active = 1 AND s.expires_at > NOW()
     ${connection ? 'FOR SHARE' : ''}`,
    [id, userId, role]
  );
  return rows[0];
}

/**
 * 核對員工憑證和分頁身分後才將操作人附加至請求。
 * @param req 帶入登入憑證的請求
 * @param res 身分失效時使用的回應
 * @param next 驗證成功後要呼叫的下一層處理器
 */
export async function authenticate(req: AuthRequest, res: Response, next: NextFunction) {
  const role = req.get('X-Staff-Role'); // 分頁指定的工作台角色。
  const authorization = req.get('Authorization'); // 程式用戶端提供的授權標頭。
  // 明確授權標頭優先，未提供時才依角色讀 Cookie。
  const token = authorization !== undefined
    ? authorization.match(/^Bearer (\S+)$/i)?.[1]
    : isRole(role) ? readStaffCookie(req.headers.cookie, role) : undefined;
  const staff = await verifyStaff(token); // 經過簽章與登入狀態檢查的員工身分。
  const expected = req.get('X-Staff-Session'); // 分頁原先登入的編號，避免換人後沿用舊畫面。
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

/**
 * 建立路由的角色檢查函式。
 * @param allowed 允許操作此路由的職務清單
 */
export function requireRole(...allowed: Role[]) {
  return /* 核對 req.staff 的職務，拒絕時由 res 回覆，通過後才呼叫 next */ (req: AuthRequest, res: Response, next: NextFunction) => {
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
