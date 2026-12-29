import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';
import { testRoles } from './roles.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url)); // Compose 設定所在的專案根目錄。
/** 為每次測試產生獨立隨機密碼。 */
const secret = () => randomBytes(32).toString('hex');

/** 建立隔離的 Compose 指令，固定使用新專案、空資料卷及隨機連接埠。 */
function createStack() {
  const project = 'pos-test-' + randomUUID(); // 避免與現有服務、網路和資料卷重名的專案名稱。
  // 測試專用的資料庫和登入設定。
  const env = {
    ...process.env, POS_NODE_ENV: 'development', POS_HTTP_PORT: '0',
    POS_DB_NAME: 'pos_test', POS_DB_USER: 'pos_test',
    POS_MYSQL_ROOT_PASSWORD: secret(), POS_DB_PASSWORD: secret(), POS_JWT_SECRET: secret(),
  };
  return /* 將子命令傳給隔離的 Compose 專案 */ (...args) => execFileSync('docker', [
    'compose', '--project-name', project, '--file', 'docker-compose.yml', '--env-file', '.env.example',
    ...args,
  ], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 600_000 }).trim();
}

/**
 * 透過反向代理登入並取得測試憑證。
 * @param url 容器對外網址
 * @param username 示範職員的帳號
 */
async function login(url, username) {
  // 登入 API 的實際回應。
  const response = await fetch(url + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ username, password: '123456' }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).token;
}

// 用實際容器驗證代理、瀏覽器與資料持久化。
test('Docker Compose 的 Nginx、API 與 MySQL', { timeout: 900_000 }, async t => {
  const compose = createStack(); // 只操作本次測試堆疊的指令。
  // 測試結束後清理本次建立的容器與資料卷。
  t.after(() => compose('down', '--volumes', '--rmi', 'local', '--timeout', '5'));
  /** 建置服務並等候健康檢查，回傳實際綁定的本機網址。 */
  const start = () => {
    compose('up', '-d', '--build', '--wait', '--wait-timeout', '180');
    const binding = compose('port', 'web', '8080'); // Docker 為網頁服務分配的本機連接埠。
    assert.match(binding, /^127\.0\.0\.1:[1-9]\d*$/);
    return 'http://' + binding;
  };
  const url = start(); // 本輪服務通過檢查後的網址。

  await t.test('三個服務健康，SPA 深層連結可重整，靜態資源及 API 錯誤不回傳首頁', /* 區分前端路由、靜態檔與 API 回應 */ async () => {
    // 各容器回報的健康狀態。
    const states = compose('ps', '--format', '{{.Service}}:{{.Health}}').split(/\r?\n/);
    assert.deepEqual(states.sort(), ['api:healthy', 'mysql:healthy', 'web:healthy']);
    const index = await (await fetch(url)).text(); // 判斷是否回傳 SPA 首頁的比對基準。
    assert.match(index, /id="root"/);
    // 逐一測試直接開啟的前端路由。
    for (const path of ['/order/A1?token=example', '/kitchen', '/pos', '/admin', '/demo']) {
      assert.equal(await (await fetch(url + path)).text(), index);
    }
    // 檢查不存在的資源與 API 路徑。
    for (const path of ['/assets/unknown.js', '/.env', '/.vite/manifest.json', '/api/not-found']) {
      assert.equal((await fetch(url + path)).status, 404);
    }
    const health = await fetch(url + '/api/health'); // 經過 Nginx 的後端健康回應。
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
    assert.equal((await fetch(url + '/api/health', { headers: { Origin: 'http://localhost:1' } })).status, 403);
  });

  await t.test('僅用 WebSocket 通過 Nginx，完成收銀驗證與訂閱', /* 核對代理後的收銀頻道訂閱 */ async () => {
    const token = await login(url, 'cashier'); // 收銀員的即時連線憑證。
    // 強制使用 WebSocket 驗證代理升級。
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

  // 容器內實際提供的 Vite 建置清單。
  const manifest = JSON.parse(compose('exec', '-T', 'web', 'cat', '/usr/share/nginx/html/.vite/manifest.json'));
  await testRoles(t, url, manifest);

  await t.test('MySQL 停止時回應 503，重建後保留登入、工作站、菜單、照片和含零元交易的五筆有效訂單', /* 模擬資料庫離線後重建與恢復 */ async () => {
    const token = await login(url, 'boss'); // 重啟前取得的老闆登入憑證。
    compose('stop', '--timeout', '5', 'mysql');
    // 停止資料庫期間的健康回應。
    const health = await fetch(url + '/api/health', { signal: AbortSignal.timeout(15_000) });
    assert.equal(health.status, 503);
    compose('down', '--timeout', '5');
    const restarted = start(); // 重建後重新偵測的本機網址。
    // 重啟後用原登入取得的營運報表。
    const report = await fetch(restarted + '/api/admin/analytics', {
      headers: { Authorization: 'Bearer ' + token },
    });
    assert.equal(report.status, 200);
    // 比對持久化前後的業績、加價和對帳差額。
    const { kpi, modifierRevenue, reconciliation } = await report.json();
    assert.equal(kpi.paidOrderCount, 5);
    assert.equal(kpi.totalRevenue, 788);
    assert.equal(modifierRevenue, 48);
    assert.equal(reconciliation.mismatchCount, 0);
    // 重啟後的食材與庫存快照。
    const inventory = await (await fetch(restarted + '/api/admin/inventory', {
      headers: { Authorization: 'Bearer ' + token },
    })).json();
    assert.equal(inventory.ingredients[0].stock, 150);
    assert.equal(inventory.recipes[0].quantity, 150);
    assert.equal(inventory.movements[0].delta, 150);
    const { items } = await (await fetch(restarted + '/api/menu')).json(); // 重啟後供顧客讀取的菜單。
    assert.equal(items.filter(/* 查找指定名稱的庫存資料 */ item => item.name === '測試紅茶').length, 1);
    assert.equal(items.find(/* 比對初始品項編號 */ item => item.id === 1).stock, 19);
    // 核對自訂餐點與圖片是否仍在的測試品項。
    const tea = items.find(/* 找到新建立的奶茶 */ item => item.name === '限定奶茶');
    assert.equal(tea.stock, 0);
    assert.equal(tea.station, 'DRINK');
    assert.equal(tea.groupIds.length, 2);
    assert.equal((await fetch(restarted + tea.image_url)).headers.get('content-type'), 'image/webp');
  });
});
