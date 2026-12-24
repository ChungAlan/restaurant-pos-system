import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';

export interface AuthUser {
  id: number;
  username: string;
  displayName: string;
  role: 'ADMIN' | 'KITCHEN' | 'CASHIER';
}

export interface AuthRequest extends Request {
  user?: AuthUser;
}

export function getJwtSecret(): string {
  return process.env.JWT_SECRET || 'restaurant_pos_dev_secret_change_in_prod';
}

export function authenticate(req: AuthRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ message: '請先登入帳號' });
    return;
  }

  const token = authHeader.slice(7);
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as AuthUser;
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ message: '登入憑證無效或已過期，請重新登入' });
  }
}

export function requireRole(...allowedRoles: Array<AuthUser['role']>) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      res.status(401).json({ message: '尚未驗證身分' });
      return;
    }
    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({ message: '權限不足，僅限管理員存取此功能' });
      return;
    }
    next();
  };
}