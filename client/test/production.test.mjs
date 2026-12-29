import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { preview } from 'vite';
import { base, startServer } from '../../server/test/environment.mjs';
import { testRoles } from './roles.mjs';

// 在正式建置上執行各角色操作。
test('正式建置的分頁載入與跨角色操作', { timeout: 360_000 }, async t => {
  const root = fileURLToPath(new URL('../', import.meta.url)); // 前端專案根目錄。
  // 用於追蹤分頁下載情況的建置清單。
  const manifest = JSON.parse(await readFile(new URL('../dist/.vite/manifest.json', import.meta.url), 'utf8'));
  await startServer();
  process.env.API_TARGET = base;
  // 提供正式建置檔的本機預覽服務。
  const app = await preview({ root, preview: { host: '127.0.0.1', port: 0 } });
  // 結束測試後關閉預覽服務。
  t.after(() => app.close());
  // 避免測試交易經由開發伺服器寫入本機資料。
  assert.equal(app.config.preview.proxy['/api'].target, base);
  assert.equal(app.config.preview.proxy['/socket.io'].target, base);
  await testRoles(t, 'http://127.0.0.1:' + app.httpServer.address().port, manifest);
});
