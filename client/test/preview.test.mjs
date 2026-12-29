import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { io } from 'socket.io-client';
import { previewCompose, previewPasswords, previewUrl } from '../../scripts/preview.mjs';
import { testRoles } from './roles.mjs';

// 只手動驗收本機建立的空白展示站，避免測試交易寫入已有訂單的資料庫。
test('臨時 HTTPS 展示站首次驗收', { timeout: 300_000 }, async t => {
  const compose = previewCompose(); // 隔離展示環境的 Compose 操作。
  const url = previewUrl(compose); // 從通道紀錄取得的 HTTPS 入口。
  assert.ok(url, '請先執行 node scripts/preview.mjs up');
  const passwords = await previewPasswords(); // 本機保存的展示員工密碼。
  /**
   * 向展示站發出有逾時限制的請求。
   * @param path 相對於展示網址的路徑
   * @param options 額外的 HTTP 請求設定
   */
  const request = (path, options) => fetch(url + path, {
    signal: AbortSignal.timeout(15_000), redirect: 'error', ...options,
  });
  /**
   * 以指定帳密驗證展示站登入。
   * @param username 員工帳號
   * @param password 要驗證的登入密碼
   */
  const login = (username, password) => request('/api/auth/login', {
    method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  await t.test('HTTP 轉 HTTPS，登入、權限與即時連線使用安全通道', /* 檢查安全連線、來源限制和登入權限 */ async () => {
    // 檢查一般 HTTP 入口的重新導向回應。
    const redirect = await fetch(url.replace('https:', 'http:') + '/pos', { redirect: 'manual' });
    assert.ok([301, 302, 307, 308].includes(redirect.status));
    assert.equal(redirect.headers.get('location'), url + '/pos');
    assert.equal((await request('/api/health')).status, 200);
    assert.equal((await request('/api/pos/tables')).status, 401);
    assert.equal((await request('/api/admin/analytics')).status, 401);
    assert.equal((await request('/.env')).status, 404);
    assert.equal((await request('/api/health', { headers: { Origin: 'https://example.org' } })).status, 403);
    // 逐一確認展示帳號不能用範例密碼登入。
    for (const username of Object.keys(passwords)) {
      assert.equal((await login(username, '123456')).status, 401);
    }
    const response = await login('cashier', passwords.cashier); // 以展示密碼登入收銀員的結果。
    assert.equal(response.status, 200);
    const { token } = await response.json(); // 測試安全即時連線用的身分憑證。
    // 經加密通道連線的收銀工作台。
    const socket = io(url, {
      auth: { token }, transports: ['websocket'], extraHeaders: { Origin: url }, reconnection: false,
    });
    try {
      await once(socket, 'connect', { signal: AbortSignal.timeout(15_000) });
      assert.equal(socket.io.engine.transport.name, 'websocket');
      assert.equal(await socket.timeout(8000).emitWithAck('join_room', 'pos'), true);
    } finally {
      socket.disconnect();
      await request('/api/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
    }
  });

  // 避免在已有訂單的展示站建立測試交易。
  const count = compose('exec', '-T', 'mysql', 'sh', '-c',
    'MYSQL_PWD="$MYSQL_PASSWORD" mysql -u "$MYSQL_USER" "$MYSQL_DATABASE" -Nse "SELECT COUNT(*) FROM orders"');
  assert.equal(count, '0', '此展示站已有訂單，略過會建立測試交易的驗收流程。');
  // 展示站使用的實際建置清單。
  const manifest = JSON.parse(compose('exec', '-T', 'web', 'cat', '/usr/share/nginx/html/.vite/manifest.json'));
  await testRoles(t, url, manifest, passwords);
});
