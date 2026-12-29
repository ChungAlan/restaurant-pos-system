import dotenv from 'dotenv';
import type { ConnectionOptions } from 'mysql2/promise';

dotenv.config();

// 由環境設定取得的連線參數，供初始化與應用程式共用。
export const dbConfig = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || 'rootpassword',
  database: process.env.DB_NAME || 'restaurant_pos',
  allowPublicKeyRetrieval: true,
} satisfies ConnectionOptions;
