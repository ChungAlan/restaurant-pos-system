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
const docker = (...args) => execFileSync('docker', args, {
  encoding: 'utf8', windowsHide: true, timeout: 120000,
}).trim();

export async function startServer(timeZone = 'Asia/Taipei') {
  // 僅在本次測試建立的容器上執行，不使用開發資料庫。
  const database = 'pos_test_' + randomUUID().replaceAll('-', '');
  process.env.MYSQL_DATABASE = database;
  process.env.MYSQL_USER = 'pos_test';
  process.env.MYSQL_PASSWORD = randomUUID();
  container = docker('run', '--rm', '-d', '--tmpfs', '/var/lib/mysql', '-p', '127.0.0.1::3306',
    '-e', 'MYSQL_RANDOM_ROOT_PASSWORD=yes', '-e', 'MYSQL_DATABASE', '-e', 'MYSQL_USER',
    '-e', 'MYSQL_PASSWORD', '-e', 'TZ=' + timeZone, 'mysql:8.0', '--skip-log-bin');
  assert.match(container, /^[0-9a-f]{64}$/);
  const port = docker('port', container, '3306/tcp').match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  assert.ok(port && port !== '3306');
  Object.assign(process.env, {
    DB_HOST: '127.0.0.1', DB_PORT: port, DB_NAME: database, DB_USER: 'pos_test',
    DB_PASSWORD: process.env.MYSQL_PASSWORD, JWT_SECRET: randomUUID(), NODE_ENV: 'test',
  });
  const { dbConfig } = await import('../src/dbConfig.ts');
  assert.equal(dbConfig.database, database);
  assert.equal(dbConfig.port, Number(port));
  for (let attempt = 0; ; attempt++) {
    try {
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
  const app = await import('../src/app.ts');
  io = app.io;
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  base = 'http://127.0.0.1:' + app.server.address().port;
}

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

export async function api(path, body, method = 'POST', token) {
  const response = await fetch(base + '/api' + path, {
    method: body ? method : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, data: await response.json() };
}

export async function loginAs(username) {
  const reply = await api('/auth/login', { username, password: '123456' });
  assert.equal(reply.status, 200);
  assert.ok(reply.data.token);
  return reply.data.token;
}

export async function sql(query, values) {
  return (await pool.query(query, values))[0];
}
