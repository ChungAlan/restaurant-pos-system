import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { RowDataPacket } from 'mysql2';
import { pool } from '../db.js'; // CommonJS 請改成 '../db'
import {
  authenticate,
  getJwtSecret,
  type AuthRequest,
  type AuthUser,
} from '../middleware/auth.js'; // CommonJS 請改成 '../middleware/auth'

interface UserRow extends RowDataPacket {
  id: number;
  username: string;
  password_hash: string;
  display_name: string;
  role: 'ADMIN' | 'KITCHEN' | 'CASHIER';
  is_active: number;
}

export function createAuthRouter() {
  const router = Router();

  // 員工登入並簽發 JWT（8 小時效期）
  router.post('/auth/login', async (req, res) => {
    const { username, password } = req.body as {
      username?: string;
      password?: string;
    };

    if (!username || !password) {
      res.status(400).json({ message: '請輸入帳號與密碼' });
      return;
    }

    try {
      const [rows] = await pool.query<UserRow[]>(
        `SELECT id, username, password_hash, display_name, role, is_active
         FROM users
         WHERE username = ?`,
        [username.trim()]
      );

      if (rows.length === 0 || rows[0].is_active !== 1) {
        res.status(401).json({ message: '帳號或密碼錯誤' });
        return;
      }

      const user = rows[0];
      let isPasswordValid = false;

      // 首次使用種子帳號時，將預設密碼 123456 自動升級為 bcrypt 雜湊寫入 DB
      if (user.password_hash === 'temp_hash_replace_later') {
        if (password === '123456') {
          const hashed = await bcrypt.hash(password, 10);
          await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [
            hashed,
            user.id,
          ]);
          isPasswordValid = true;
        }
      } else {
        isPasswordValid = await bcrypt.compare(password, user.password_hash);
      }

      if (!isPasswordValid) {
        res.status(401).json({ message: '帳號或密碼錯誤' });
        return;
      }

      const payload: AuthUser = {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        role: user.role,
      };

      const token = jwt.sign(payload, getJwtSecret(), { expiresIn: '8h' });

      res.json({
        token,
        user: payload,
      });
    } catch (error) {
      console.error('Login failed:', error);
      res.status(500).json({ message: '登入失敗，請稍後再試' });
    }
  });

  // 驗證目前登入身分
  router.get('/auth/me', authenticate, (req: AuthRequest, res) => {
    res.json({ user: req.user });
  });

  return router;
}