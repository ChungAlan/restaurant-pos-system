import mysql from 'mysql2/promise';
import { dbConfig } from './dbConfig.js';

// API 請求和交易共用的 MySQL 連線池。
export const pool = mysql.createPool({
  ...dbConfig,
  timezone: 'Z',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});

// MySQL 依連線時區輸出 TIMESTAMP。每條新連線須與 mysql2 的解析時區一致，
// 否則在 UTC 主機讀取台灣資料庫時，新訂單會被解讀成八小時後才建立。
// 新連線先統一資料庫時區，讓時間欄位能以 UTC 讀寫。
pool.on('connection', connection => {
  connection.query("SET SESSION time_zone = '+00:00'");
});
