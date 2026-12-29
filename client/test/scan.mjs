import assert from 'node:assert/strict';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';

/**
 * 解碼收銀頁實際顯示的 QR Code，確認圖碼與備用連結指向同一桌次。
 * @param pos 外場收銀頁面
 * @param table 要掃描的桌號
 */
export async function scanTable(pos, table) {
  await pos.getByRole('button', { name: '顯示點餐碼' }).click();
  const dialog = pos.getByRole('dialog', { name: table + ' 桌' }); // 指定桌號的掃碼對話框。
  // 從畫面截取的 QR Code 圖片。
  const png = await dialog.getByRole('img', { name: table + ' 桌點餐碼' }).screenshot();
  const { data, width, height } = PNG.sync.read(png); // 解碼器需要的像素與圖片尺寸。
  const result = jsQR(new Uint8ClampedArray(data), width, height); // 從像素辨識出的條碼內容。
  assert.ok(result, '無法解讀收銀台上的點餐碼');
  const url = new URL(result.data); // 解析後可核對桌號與憑證的連結。
  assert.equal(url.origin, new URL(pos.url()).origin);
  assert.equal(url.pathname, '/order/' + table);
  assert.equal(url.search, '');
  assert.ok(new URLSearchParams(url.hash.slice(1)).get('token'));
  await dialog.getByRole('button', { name: '關閉點餐碼' }).click();
  // 畫面提供的文字連結，應與圖碼完全相同。
  const href = await pos.getByRole('link', { name: '開啟點餐頁' }).getAttribute('href');
  assert.ok(href === url.href, '點餐碼和備用連結不同');
  return url.href;
}
