import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { scanTable } from './scan.mjs';
import { setupMenu, orderCustomTea, finishTea } from './menu.mjs';
import { kitchenWorkflow } from './kitchen.mjs';

const button = (page, name) => page.getByRole('button', { name });
const visible = (page, text) => page.getByText(text, { exact: true }).waitFor();

async function order(customer, name) {
  await button(customer, '加入 ' + name).click();
  await button(customer, '查看購物車').click();
  await button(customer, '確認送出訂單').click();
  await visible(customer, '等待接單');
}

export async function testRoles(t, baseURL, manifest, credentials) {
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),
  });
  try {
    await exerciseRoles(t, browser, baseURL, manifest, credentials);
  } finally {
    await browser.close();
  }
}

async function exerciseRoles(t, browser, baseURL, manifest, credentials) {
  async function login(page, username) {
    const password = credentials ? credentials[username] : '123456';
    assert.ok(password, '缺少測試用員工密碼');
    await page.getByLabel('帳號').fill(username);
    await page.getByLabel('密碼').fill(password);
    await button(page, /^登入/).click();
  }

  const entries = new Map(Object.values(manifest)
    .filter(chunk => chunk.isDynamicEntry)
    .map(chunk => ['/' + chunk.file, chunk.name]));
  const requests = new Map();
  const errors = [];

  async function open(path, mobile = false) {
    const page = await browser.newPage({
      baseURL,
      isMobile: mobile,
      hasTouch: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1600, height: 960 },
    });
    page.setDefaultTimeout(credentials ? 30_000 : 12_000);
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
    if (credentials) {
      for (const page of [admin, kitchen, pos]) {
        const cookies = await page.context().cookies();
        assert.ok(cookies.some(c => c.name.startsWith('pos_staff_') && c.secure && c.httpOnly && c.sameSite === 'Strict'));
      }
    }
    await button(pos, /B1/).click();
    await pos.getByRole('heading', { name: 'B1 桌', exact: true }).waitFor();
    assert.deepEqual([...requests.get(pos)], ['StaffGate', 'PosCashierPage']);
    const link = await scanTable(pos, 'B1');
    const customer = await open(link, true);
    await visible(customer, '桌號 B1');
    await customer.reload();
    await visible(customer, '桌號 B1');
    assert.ok(await customer.locator('html').evaluate(root => root.scrollWidth <= root.clientWidth));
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
    assert.deepEqual([...requests.get(admin)], ['StaffGate', 'AdminDashboardPage', 'MenuManager', 'SalesChart']);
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
    const newLink = await scanTable(pos, 'B1');
    assert.ok(newLink !== link, '清桌後應產生不同的點餐碼');
    await customer.reload();
    await visible(customer, '無法進入點餐');
    await customer.goto(newLink);
    await visible(customer, '桌號 B1');
    await visible(customer, '已點紀錄 (0)');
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
  await t.test('老闆維護菜單，手機自訂兩種規格，調價核對、出餐、收款與對帳', async () => {
    const admin = await open('/admin');
    await login(admin, 'boss');
    await setupMenu(admin);
    const pos = await open('/pos');
    await login(pos, 'cashier');
    await button(pos, /A1/).click();
    const customer = await open(await scanTable(pos, 'A1'), true);
    const kitchen = await open('/kitchen');
    await login(kitchen, 'chef');
    await visible(kitchen, '即時連線中');
    await orderCustomTea(customer, admin);
    await finishTea({ admin, customer, kitchen, pos });
  });
  await t.test('分站接單、售完同步、跨桌彙總與全部備齊後出餐結帳', async () => {
    await kitchenWorkflow({ open, login });
  });
  await t.test('兩支手機同桌點餐，外場移桌並換碼，廚房同步新桌號', async () => {
    const pos = await open('/pos');
    await login(pos, 'cashier');
    await button(pos, /B1/).click();
    await pos.getByLabel('用餐人數', { exact: true }).fill('2');
    await button(pos, '開桌').click();
    await button(pos, '更新人數').waitFor();
    const link = await scanTable(pos, 'B1');
    const first = await open(link, true);
    const second = await open(link, true);
    const kitchen = await open('/kitchen');
    await login(kitchen, 'chef');
    await visible(kitchen, '即時連線中');
    for (const [phone, label, item] of [[first,'小明','松露薯條'],[second,'小美','莊園美式咖啡']]) {
      await button(phone, '加入 ' + item).click();
      await button(phone, /查看購物車/).click();
      await phone.getByLabel('點餐人').fill(label);
      await button(phone, '確認送出訂單').click();
      await visible(phone, '點餐人 · ' + label);
    }
    await visible(first, '點餐人 · 小美');
    await button(first, '只看我的').click();
    assert.equal(await first.getByText('點餐人 · 小美').count(), 0);
    await pos.getByText('移桌與併桌').click();
    await pos.getByLabel('目標桌位').selectOption({ label: 'A2 · 空桌' });
    pos.once('dialog', dialog => dialog.accept());
    await button(pos, '確認移桌').click();
    await visible(first, '無法進入點餐');
    await visible(second, '無法進入點餐');
    await button(pos, /A2/).click();
    await kitchen.getByRole('heading', { name: 'A2', exact: true }).first().waitFor();
    const newPhone = await open(await scanTable(pos, 'A2'), true);
    await button(newPhone, /已點紀錄/).click();
    await visible(newPhone, '本桌未結帳 NT$ 210');
    for (const label of ['小明','小美']) {
      const ticket = pos.getByText('點餐人 · ' + label);
      await ticket.waitFor();
      pos.once('dialog', dialog => dialog.accept());
      await ticket.locator('..').getByRole('button', { name: '取消整單' }).click();
      await ticket.waitFor({ state: 'hidden' });
    }
    await button(pos, /完成清桌/).click();
    await visible(newPhone, '無法進入點餐');
  });
  await t.test('開班、折抵、平均分帳混合收款、查收據、退款及交班', async () => {
    const pos = await open('/pos');
    await login(pos, 'cashier');
    await button(pos, '交班與收據').click();
    await pos.getByLabel('開班備用金').fill('500');
    await button(pos, '確認開班').click();
    await visible(pos, '應有現金 NT$ 500');
    await button(pos, '返回收銀').click();
    await button(pos, /B1/).click();
    const phone = await open(await scanTable(pos, 'B1'), true);
    const kitchen = await open('/kitchen');
    await login(kitchen, 'chef');
    await order(phone, '松露薯條');
    await button(kitchen, '開始製作').click();
    await button(kitchen, '製作完成').click();
    await button(pos, '確認送餐').click();
    await button(pos, '折抵與分帳').click();
    await pos.getByLabel('折抵金額').fill('20');
    await button(pos, '平均分配').click();
    await pos.getByLabel('第 2 筆方式').selectOption('CARD');
    await visible(pos, '折抵後應收 NT$ 100');
    pos.once('dialog', d => d.accept());
    await button(pos, '確認分帳收款').click();
    await visible(pos, '結帳完成收據（合併 1 筆訂單）');
    await button(pos, /完成清桌/).click();
    await visible(phone, '無法進入點餐');
    await button(pos, '交班與收據').click();
    await visible(pos, '應有現金 NT$ 550');
    await pos.locator('summary').filter({ hasText: 'B1' }).first().click();
    await pos.getByLabel('退款原因').fill('客訴退款');
    pos.once('dialog', d => d.accept());
    await button(pos, '整筆退款').click();
    await visible(pos, '應有現金 NT$ 500');
    await pos.getByLabel('實際盤點').fill('499');
    await button(pos, '確認交班').click();
    await visible(pos, '交班差額 NT$ -1');
  });
  await t.test('老闆新增廚房員工，停權同步登出並保留收款和帳號異動紀錄', async () => {
    const admin = await open('/admin');
    await login(admin, 'boss');
    await button(admin, '員工與紀錄').click();
    await visible(admin, '客訴退款');
    const password = randomUUID();
    await admin.getByLabel('員工帳號').fill('test-crew');
    await admin.getByLabel('員工姓名').fill('小冬');
    await admin.getByLabel('員工職務').selectOption('KITCHEN');
    await admin.getByLabel('登入密碼').fill(password);
    await button(admin, '建立員工').click();
    await button(admin, '編輯 test-crew').click();
    const kitchen = await open('/kitchen');
    await kitchen.getByLabel('帳號').fill('test-crew');
    await kitchen.getByLabel('密碼').fill(password);
    await button(kitchen, /^登入/).click();
    await visible(kitchen, '即時連線中');
    await admin.getByLabel('啟用帳號').uncheck();
    await button(admin, '儲存員工').click();
    await visible(kitchen, '此工作台已登出或登入已到期，請重新登入');
    await visible(admin, '小冬 · KITCHEN · 停用');
    await kitchen.close();
    await admin.close();
  });
  await t.test('老闆綁定薯條配方，手機點走最後一份，外場取消後食材和可售量同步恢復', async () => {
    const admin = await open('/admin');
    await login(admin, 'boss');
    await button(admin, '食材與配方').click();
    await admin.getByLabel('食材名稱').fill('馬鈴薯');
    await admin.getByLabel('計量單位').fill('g');
    await admin.getByLabel('目前庫存').fill('150');
    await admin.getByLabel('安全存量').fill('50');
    await admin.getByLabel('單位成本').fill('0.1');
    await button(admin, '新增食材').click();
    await visible(admin, '150 g');
    await admin.getByLabel('配方餐點').selectOption({ label: '松露薯條' });
    await admin.getByLabel('馬鈴薯每份用量').fill('150');
    await visible(admin, '每份食材成本 NT$ 15');
    await button(admin, '儲存配方').click();
    await visible(admin, '已儲存配方');
    const pos = await open('/pos');
    await login(pos, 'cashier');
    await button(pos, /B1/).click();
    const phone = await open(await scanTable(pos, 'B1'), true);
    await visible(phone, '限量剩 1 份');
    await order(phone, '松露薯條');
    await visible(admin, '0 g');
    await visible(admin, '需補貨');
    pos.once('dialog', d => d.accept());
    await button(pos, '取消整單').click();
    await visible(admin, '150 g');
    await visible(admin, '取消未開工餐點');
    await phone.reload();
    await visible(phone, '限量剩 1 份');
    await button(pos, /完成清桌/).click();
    await visible(phone, '無法進入點餐');
    await Promise.all([admin.close(), pos.close(), phone.close()]);
  });
  await t.test('進階分析核對折抵、退款、圖表、成本缺值和不同區間 CSV', async () => {
    const admin = await open('/admin');
    await login(admin, 'boss');
    await button(admin, '進階分析').click();
    await visible(admin, '淨營收 NT$ 788');
    await visible(admin, '完整成本 0 / 4 單');
    await visible(admin, '尚無完整配方的結帳紀錄');
    await admin.getByRole('figure', { name: '各站平均處理秒數' }).getByText('炸台').waitFor();
    for (const days of [30, 90]) {
      await button(admin, `近 ${days} 天`).click();
      await visible(admin, '淨營收 NT$ 788');
      const [download] = await Promise.all([
        admin.waitForEvent('download'), button(admin, '匯出分析 CSV').click(),
      ]);
      const csv = await readFile(await download.path(), 'utf8');
      assert.ok(csv.includes(`分析天數,${days}`));
      assert.ok(csv.includes('折抵前銷售額,908'));
      assert.ok(csv.includes('折抵金額,20'));
      assert.ok(csv.includes('退款金額,100'));
      assert.ok(csv.includes('淨營收,788'));
      assert.ok(csv.includes('食材毛利,\r\n'));
      assert.ok(csv.includes('炸台,'));
    }
    await admin.close();
  });
  assert.deepEqual(errors, []);
}
