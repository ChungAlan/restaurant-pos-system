import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';
import { testRoles } from './roles.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const secret = () => randomBytes(32).toString('hex');

// 固定使用新專案、空資料卷及隨機連接埠，不接受外部服務網址。
function createStack() {
  const project = 'pos-test-' + randomUUID();
  const env = {
    ...process.env, POS_NODE_ENV: 'development', POS_HTTP_PORT: '0',
    POS_DB_NAME: 'pos_test', POS_DB_USER: 'pos_test',
    POS_MYSQL_ROOT_PASSWORD: secret(), POS_DB_PASSWORD: secret(), POS_JWT_SECRET: secret(),
  };
  return (...args) => execFileSync('docker', [
    'compose', '--project-name', project, '--file', 'docker-compose.yml', '--env-file', '.env.example',
    ...args,
  ], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 600_000 }).trim();
}

async function login(url, username) {
  const response = await fetch(url + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ username, password: '123456' }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).token;
}

test('Docker Compose 的 Nginx、API 與 MySQL', { timeout: 900_000 }, async t => {
  const compose = createStack();
  t.after(() => compose('down', '--volumes', '--rmi', 'local', '--timeout', '5'));
  const start = () => {
    compose('up', '-d', '--build', '--wait', '--wait-timeout', '180');
    const binding = compose('port', 'web', '8080');
    assert.match(binding, /^127\.0\.0\.1:[1-9]\d*$/);
    return 'http://' + binding;
  };
  const url = start();

  await t.test('三個服務健康，SPA 深層連結可重整，靜態資源及 API 錯誤不回傳首頁', async () => {
    const states = compose('ps', '--format', '{{.Service}}:{{.Health}}').split(/\r?\n/);
    assert.deepEqual(states.sort(), ['api:healthy', 'mysql:healthy', 'web:healthy']);
    const index = await (await fetch(url)).text();
    assert.match(index, /id="root"/);
    for (const path of ['/order/A1?token=example', '/kitchen', '/pos', '/admin', '/demo']) {
      assert.equal(await (await fetch(url + path)).text(), index);
    }
    for (const path of ['/assets/unknown.js', '/.env', '/.vite/manifest.json', '/api/not-found']) {
      assert.equal((await fetch(url + path)).status, 404);
    }
    const health = await fetch(url + '/api/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
    assert.equal((await fetch(url + '/api/health', { headers: { Origin: 'http://localhost:1' } })).status, 403);
  });

  await t.test('僅用 WebSocket 通過 Nginx，完成收銀驗證與訂閱', async () => {
    const token = await login(url, 'cashier');
    const socket = io(url, {
      auth: { token }, transports: ['websocket'], extraHeaders: { Origin: url }, reconnection: false,
    });
    try {
      await once(socket, 'connect', { signal: AbortSignal.timeout(10_000) });
      assert.equal(socket.io.engine.transport.name, 'websocket');
      assert.equal(await socket.timeout(5000).emitWithAck('join_room', 'pos'), true);
    } finally {
      socket.disconnect();
    }
  });

  const manifest = JSON.parse(compose('exec', '-T', 'web', 'cat', '/usr/share/nginx/html/.vite/manifest.json'));
  await testRoles(t, url, manifest);

  await t.test('MySQL 停止時回應 503，重建後仍保留登入、工作站、客製菜單、照片和四筆已結帳訂單', async () => {
    const token = await login(url, 'boss');
    compose('stop', '--timeout', '5', 'mysql');
    const health = await fetch(url + '/api/health', { signal: AbortSignal.timeout(15_000) });
    assert.equal(health.status, 503);
    compose('down', '--timeout', '5');
    const restarted = start();
    const report = await fetch(restarted + '/api/admin/analytics', {
      headers: { Authorization: 'Bearer ' + token },
    });
    assert.equal(report.status, 200);
    const { kpi, modifierRevenue, reconciliation } = await report.json();
    assert.equal(kpi.paidOrderCount, 4);
    assert.equal(kpi.totalRevenue, 788);
    assert.equal(modifierRevenue, 48);
    assert.equal(reconciliation.mismatchCount, 0);
    const inventory = await (await fetch(restarted + '/api/admin/inventory', {
      headers: { Authorization: 'Bearer ' + token },
    })).json();
    assert.equal(inventory.ingredients[0].stock, 150);
    assert.equal(inventory.recipes[0].quantity, 150);
    assert.equal(inventory.movements[0].delta, 150);
    const { items } = await (await fetch(restarted + '/api/menu')).json();
    assert.equal(items.filter(item => item.name === '測試紅茶').length, 1);
    assert.equal(items.find(item => item.id === 1).stock, 19);
    const tea = items.find(item => item.name === '限定奶茶');
    assert.equal(tea.stock, 0);
    assert.equal(tea.station, 'DRINK');
    assert.equal(tea.groupIds.length, 2);
    assert.equal((await fetch(restarted + tea.image_url)).headers.get('content-type'), 'image/webp');
  });
});
