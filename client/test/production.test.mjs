import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { preview } from 'vite';
import { base, startServer } from '../../server/test/environment.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(new URL('../dist/.vite/manifest.json', import.meta.url), 'utf8'));
const entries = new Map(Object.values(manifest)
  .filter(chunk => chunk.isDynamicEntry)
  .map(chunk => ['/' + chunk.file, chunk.name]));
const button = (page, name) => page.getByRole('button', { name });
const visible = (page, text) => page.getByText(text, { exact: true }).waitFor();

async function login(page, username) {
  await page.getByLabel('帳號').fill(username);
  await page.getByLabel('密碼').fill('123456');
  await button(page, /^登入/).click();
}

async function order(customer, name) {
  await button(customer, '加入 ' + name).click();
  await button(customer, '查看購物車').click();
  await button(customer, '確認送出訂單').click();
  await visible(customer, '等待接單');
}

test('正式建置的分頁載入與跨角色操作', { timeout: 180_000 }, async t => {
  await startServer();
  process.env.API_TARGET = base;
  const app = await preview({ root, preview: { host: '127.0.0.1', port: 0 } });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
  });
  // 避免測試交易經由開發伺服器寫入本機資料。
  assert.equal(app.config.preview.proxy['/api'].target, base);
  assert.equal(app.config.preview.proxy['/socket.io'].target, base);
  browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),
  });
  const baseURL = 'http://127.0.0.1:' + app.httpServer.address().port;
  const requests = new Map();
  const errors = [];

  async function open(path, mobile = false) {
    const page = await browser.newPage({
      baseURL,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1600, height: 960 },
    });
    page.setDefaultTimeout(12_000);
    const loaded = new Set();
    requests.set(page, loaded);
    page.on('request', request => {
      const entry = entries.get(new URL(request.url()).pathname);
      if (entry) {
        loaded.add(entry);
      }
    });
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(path);
    return page;
  }

  await t.test('首頁與登入頁不預載工作台，錯誤職務無法載入後台', async () => {
    const page = await open('/');
    const adminLink = page.getByRole('link', { name: '老闆營運後台' });
    await adminLink.waitFor();
    assert.deepEqual([...requests.get(page)], []);
    await adminLink.click();
    await login(page, 'cashier');
    await visible(page, '此帳號沒有該工作台的權限');
    assert.deepEqual([...requests.get(page)], ['StaffGate']);
    await page.close();
  });

  await t.test('分頁檔案下載失敗後，重新載入原頁能恢復登入和即時連線', async () => {
    const page = await open('/kitchen');
    await page.route('**/assets/KitchenKdsPage-*.js', route => route.abort(), { times: 1 });
    await login(page, 'chef');
    await page.getByRole('alert').getByText(/頁面暫時無法顯示/).waitFor();
    await button(page, '重新載入頁面').click();
    await visible(page, '即時連線中');
    assert.equal(new URL(page.url()).pathname, '/kitchen');
    await button(page, '登出').click();
    await page.getByLabel('帳號').waitFor();
    await page.close();
  });

  await t.test('顧客加點、廚房出餐、外場合併收款、老闆即時圖表與 CSV、清桌', async () => {
    const admin = await open('/admin');
    await login(admin, 'boss');
    await visible(admin, '尚無時段資料');
    assert.deepEqual([...requests.get(admin)], ['StaffGate', 'AdminDashboardPage']);

    const kitchen = await open('/kitchen');
    await login(kitchen, 'chef');
    await visible(kitchen, '即時連線中');
    assert.deepEqual([...requests.get(kitchen)], ['StaffGate', 'KitchenKdsPage']);

    const pos = await open('/pos');
    await login(pos, 'cashier');
    await visible(pos, '即時同步中');
    await button(pos, /B1/).click();
    await visible(pos, 'B1 桌');
    assert.deepEqual([...requests.get(pos)], ['StaffGate', 'PosCashierPage']);
    const qr = pos.getByRole('link', { name: '開啟點餐頁' });
    const link = await qr.getAttribute('href');
    const customer = await open(link, true);
    await visible(customer, '桌號 B1');
    assert.deepEqual([...requests.get(customer)], ['CustomerOrderPage']);

    await button(admin, /菜單與庫存/).click();
    await admin.getByPlaceholder('例如：松露野菇燉飯').fill('測試紅茶');
    await admin.getByPlaceholder('240').fill('70');
    await button(admin, '上架新餐點').click();
    await visible(customer, '測試紅茶');
    await button(admin, '營運報表').click();

    for (const item of ['炙燒松露牛排丼', '測試紅茶']) {
      await button(customer, '瀏覽菜單').click();
      await order(customer, item);
      await button(kitchen, '開始製作').click();
      await visible(customer, '廚房製作中');
      await button(kitchen, /製作完成/).click();
      await visible(customer, '製作完成待出餐');
      await button(pos, '確認送餐').waitFor();
      assert.ok(await button(pos, '所有餐點上菜後即可結帳').isDisabled());
      await button(pos, '確認送餐').click();
      await customer.getByText('製作完成待出餐').waitFor({ state: 'hidden' });
    }

    // 延後圖表回應，確認總額和操作按鈕能先顯示。
    const charts = Promise.withResolvers();
    await admin.route('**/assets/SalesChart-*.js', async route => {
      await charts.promise;
      await route.continue();
    });
    try {
      await pos.getByPlaceholder('至少 350').fill('500');
      pos.once('dialog', dialog => dialog.accept());
      await button(pos, '確認結帳（合併 2 筆訂單）').click();
      await visible(pos, '結帳完成收據（合併 2 筆訂單）');
      await visible(pos, 'NT$ 150');
      await visible(customer, '本桌已結帳，感謝您的光臨！目前僅供查看。');
      await visible(admin, '正在載入每日營收圖…');
      await visible(admin, 'NT$ 175');
      assert.ok(await button(admin, /匯出營收明細/).isEnabled());
    } finally {
      charts.resolve();
    }
    await admin.locator('.recharts-area-curve').waitFor();
    await admin.locator('.recharts-bar-rectangle').first().waitFor({ state: 'attached' });
    assert.deepEqual([...requests.get(admin)], ['StaffGate', 'AdminDashboardPage', 'SalesChart']);
    await button(admin, '近 90 天').click();
    await admin.getByText('查看每日明細').click();
    const rows = admin.getByRole('table', { name: '每日明細' }).locator('tbody tr');
    assert.equal(await rows.count(), 90);
    assert.match(await rows.last().innerText(), /350/);
    const [download] = await Promise.all([
      admin.waitForEvent('download'),
      button(admin, /匯出營收明細/).click(),
    ]);
    const csv = await readFile(await download.path(), 'utf8');
    const records = csv.split('\r\n').slice(1).map(line => line.split(','));
    assert.equal(records.length, 2);
    assert.ok(records.every(row => row[3] === 'cashier' && row[5] === 'CASH'));
    assert.equal(records.reduce((sum, row) => sum + Number(row[6]), 0), 350);
    await button(pos, /完成清桌/).click();
    await visible(customer, '無法進入點餐');
    await button(pos, /完成清桌/).waitFor({ state: 'hidden' });
    assert.notEqual(await qr.getAttribute('href'), link);
    for (const page of [admin, kitchen, pos]) {
      await button(page, '登出').click();
      await page.getByLabel('帳號').waitFor();
    }
  });

  await t.test('三端分屏沿用收銀登入，切換桌號、送單與取消同步', async () => {
    const demo = await open('/demo');
    await login(demo, 'cashier');
    const customer = demo.frameLocator('iframe[title="Customer QR Ordering"]');
    const kitchen = demo.frameLocator('iframe[title="Kitchen KDS"]');
    const pos = demo.frameLocator('iframe[title="POS Cashier"]');
    await login(kitchen, 'chef');
    await visible(kitchen, '即時連線中');
    await visible(pos, '即時同步中');
    await button(demo, 'A2').click();
    await visible(customer, '桌號 A2');
    await button(pos, /A2/).click();
    await order(customer, '松露薯條');
    await button(kitchen, '開始製作').waitFor();
    demo.once('dialog', dialog => dialog.accept());
    await button(pos, '取消整單').click();
    await visible(customer, '已取消');
    await button(kitchen, '開始製作').waitFor({ state: 'hidden' });
    await button(pos, /完成清桌/).click();
    await visible(customer, '無法進入點餐');
    await button(demo, /重新掃碼/).click();
    await visible(customer, '桌號 A2');
    await visible(customer, '已點紀錄 (0)');
    assert.deepEqual(requests.get(demo), new Set([
      'StaffGate', 'LiveSplitDemoPage', 'KitchenKdsPage', 'PosCashierPage', 'CustomerOrderPage',
    ]));
    await demo.getByRole('link', { name: '前往老闆報表' }).click();
    await visible(demo, '老闆管理後台登入');
    assert.ok(!requests.get(demo).has('AdminDashboardPage'));
  });
  assert.deepEqual(errors, []);
});
