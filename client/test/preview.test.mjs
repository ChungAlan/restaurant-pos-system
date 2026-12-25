import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { io } from 'socket.io-client';
import { previewCompose, previewPasswords, previewUrl } from '../../scripts/preview.mjs';
import { testRoles } from './roles.mjs';

// 只允許手動驗收本機建立的空白展示站，不接受命令列傳入的站台或正式資料庫。
test('臨時 HTTPS 展示站首次驗收', { timeout: 300_000 }, async t => {
  const compose = previewCompose();
  const url = previewUrl(compose);
  assert.ok(url, '請先執行 node scripts/preview.mjs up');
  const passwords = await previewPasswords();
  const request = (path, options) => fetch(url + path, {
    signal: AbortSignal.timeout(15_000), redirect: 'error', ...options,
  });
  const login = (username, password) => request('/api/auth/login', {
    method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  await t.test('HTTP 轉 HTTPS，登入、權限與即時連線使用安全通道', async () => {
    const redirect = await fetch(url.replace('https:', 'http:') + '/pos', { redirect: 'manual' });
    assert.ok([301, 302, 307, 308].includes(redirect.status));
    assert.equal(redirect.headers.get('location'), url + '/pos');
    assert.equal((await request('/api/health')).status, 200);
    assert.equal((await request('/api/pos/tables')).status, 401);
    assert.equal((await request('/api/admin/analytics')).status, 401);
    assert.equal((await request('/.env')).status, 404);
    assert.equal((await request('/api/health', { headers: { Origin: 'https://example.org' } })).status, 403);
    for (const username of Object.keys(passwords)) {
      assert.equal((await login(username, '123456')).status, 401);
    }
    const response = await login('cashier', passwords.cashier);
    assert.equal(response.status, 200);
    const { token } = await response.json();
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

  const count = compose('exec', '-T', 'mysql', 'sh', '-c',
    'MYSQL_PWD="$MYSQL_PASSWORD" mysql -u "$MYSQL_USER" "$MYSQL_DATABASE" -Nse "SELECT COUNT(*) FROM orders"');
  assert.equal(count, '0', '此展示站已有訂單，略過會建立測試交易的驗收流程。');
  const manifest = JSON.parse(compose('exec', '-T', 'web', 'cat', '/usr/share/nginx/html/.vite/manifest.json'));
  await testRoles(t, url, manifest, passwords);
});
