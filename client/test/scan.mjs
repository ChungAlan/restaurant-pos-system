import assert from 'node:assert/strict';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';

// 解讀收銀台實際顯示的像素，檢查圖碼與備用連結皆指向同一桌。
export async function scanTable(pos, table) {
  await pos.getByRole('button', { name: '顯示點餐碼' }).click();
  const dialog = pos.getByRole('dialog', { name: table + ' 桌' });
  const png = await dialog.getByRole('img', { name: table + ' 桌點餐碼' }).screenshot();
  const { data, width, height } = PNG.sync.read(png);
  const result = jsQR(new Uint8ClampedArray(data), width, height);
  assert.ok(result, '無法解讀收銀台上的點餐碼');
  const url = new URL(result.data);
  assert.equal(url.origin, new URL(pos.url()).origin);
  assert.equal(url.pathname, '/order/' + table);
  assert.equal(url.search, '');
  assert.ok(new URLSearchParams(url.hash.slice(1)).get('token'));
  await dialog.getByRole('button', { name: '關閉點餐碼' }).click();
  const href = await pos.getByRole('link', { name: '開啟點餐頁' }).getAttribute('href');
  assert.ok(href === url.href, '點餐碼和備用連結不同');
  return url.href;
}
