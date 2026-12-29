import { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import mysql from 'mysql2/promise';

let container;
export let base;
let io;
export let pool;
/**
 * 在測試程序同步執行 Docker 並取得文字結果。
 * @param args 傳給 Docker 的命令及選項
 */
const docker = (...args) => execFileSync('docker', args, {
  encoding: 'utf8', windowsHide: true, timeout: 120000,
}).trim();

/**
 * 建立獨立暫存資料庫並在本機隨機埠啟動 API。
 * @param timeZone MySQL 容器作業系統使用的時區
 */
export async function startServer(timeZone = 'Asia/Taipei') {
  // 僅在本次測試建立的容器上執行，不使用開發資料庫。
  const database = 'pos_test_' + randomUUID().replaceAll('-', ''); // 每次執行產生的獨立資料庫名稱。
  process.env.MYSQL_DATABASE = database;
  process.env.MYSQL_USER = 'pos_test';
  process.env.MYSQL_PASSWORD = randomUUID();
  container = docker('run', '--rm', '-d', '--tmpfs', '/var/lib/mysql', '-p', '127.0.0.1::3306',
    '-e', 'MYSQL_RANDOM_ROOT_PASSWORD=yes', '-e', 'MYSQL_DATABASE', '-e', 'MYSQL_USER',
    '-e', 'MYSQL_PASSWORD', '-e', 'TZ=' + timeZone, 'mysql:8.0', '--skip-log-bin');
  assert.match(container, /^[0-9a-f]{64}$/);
  // Docker 隨機分配的本機 MySQL 連接埠。
  const port = docker('port', container, '3306/tcp').match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  assert.ok(port && port !== '3306');
  Object.assign(process.env, {
    DB_HOST: '127.0.0.1', DB_PORT: port, DB_NAME: database, DB_USER: 'pos_test',
    DB_PASSWORD: process.env.MYSQL_PASSWORD, JWT_SECRET: randomUUID(), NODE_ENV: 'test',
  });
  const { dbConfig } = await import('../src/dbConfig.ts'); // 設定測試環境後才讀取的連線參數。
  assert.equal(dbConfig.database, database);
  assert.equal(dbConfig.port, Number(port));
  for (let attempt = 0; ; attempt++) {
    try {
      // 檢查 MySQL 是否已能接受連線的暫用連線。
      const connection = await mysql.createConnection({ ...dbConfig, connectTimeout: 1500 });
      await connection.end();
      break;
    } catch (error) {
      if (attempt >= 60) {
        throw error;
      }
      await delay(500);
    }
  }
  await import('../src/initDb.ts');
  ({ pool } = await import('../src/db.ts'));
  const app = await import('../src/app.ts'); // 初始化資料後才建立的應用程式實例。
  io = app.io;
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  base = 'http://127.0.0.1:' + app.server.address().port;
}

// 結束後關閉即時服務與連線池，只停止本次啟動的容器。
after(async () => {
  try {
    await io?.close();
    await pool?.end();
  } finally {
    if (container && /^[0-9a-f]{64}$/.test(container)) {
      docker('stop', '--time', '5', container);
    }
  }
});

/**
 * 向本機測試服務發送 JSON 請求並保留狀態碼。
 * @param path 相對於 API 的路徑
 * @param body 送出的資料，省略時使用 GET
 * @param method 有請求內容時使用的 HTTP 方法
 * @param token 選填的員工登入憑證
 */
export async function api(path, body, method = 'POST', token) {
  // 本機 API 實際回傳的 HTTP 結果。
  const response = await fetch(base + '/api' + path, {
    method: body ? method : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, data: await response.json() };
}

/**
 * 以測試帳號登入並確認已簽發憑證。
 * @param username 示範員工登入名稱
 */
export async function loginAs(username) {
  // 取得測試角色身分的登入回應。
  const reply = await api('/auth/login', { username, password: '123456' });
  assert.equal(reply.status, 200);
  assert.ok(reply.data.token);
  return reply.data.token;
}

/**
 * 在隔離資料庫建立或核對測試資料。
 * @param query 參數化 SQL 敘述
 * @param values 對應預留位置的值
 */
export async function sql(query, values) {
  return (await pool.query(query, values))[0];
}
