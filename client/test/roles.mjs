import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { scanTable } from './scan.mjs';
import { setupMenu, orderCustomTea, finishTea } from './menu.mjs';
import { kitchenWorkflow } from './kitchen.mjs';

/**
 * 依無障礙名稱定位按鈕。
 * @param page 要操作的瀏覽器頁面或區塊
 * @param name 完整按鈕名稱或比對規則
 */
const button = (page, name) => page.getByRole('button', { name });
/**
 * 等待指定文字出現在畫面上。
 * @param page 要核對的頁面或區塊
 * @param text 預期的完整文字
 */
const visible = (page, text) => page.getByText(text, { exact: true }).waitFor();

/**
 * 從手機菜單點一份餐點並送出訂單。
 * @param customer 顧客的瀏覽器頁面
 * @param name 要點選的餐點名稱
 */
async function order(customer, name) {
  await button(customer, '加入 ' + name).click();
  await button(customer, '查看購物車').click();
  await button(customer, '確認送出訂單').click();
  await visible(customer, '等待接單');
}

/**
 * 讓清桌前的查詢最後才回來，確認顧客仍能使用清桌後的新桌碼。
 * @param demo 展示頁，負責重新掃碼
 * @param pos 展示頁內執行清桌的外場工作台
 * @param customer 顯示 A2 桌的顧客頁
 */
async function rescanAfterClear(demo, pos, customer) {
  const captured = Promise.withResolvers(); // 保留第一次掃碼的請求，等新桌碼生效才送回舊資料。
  const rescan = button(demo, /重新掃碼/); // 展示頁上的重新掃碼按鈕。
  let delayed = false;
  // 只延遲外框的第一個請求，內嵌收銀頁仍可即時查詢桌況。
  await demo.route('**/api/pos/tables', route => {
    if (delayed || route.request().frame() !== demo.mainFrame()) {
      return route.continue();
    }
    delayed = true;
    captured.resolve(route);
  });
  await rescan.click();
  const previous = await captured.promise; // 展示外框在清桌前送出的桌況查詢。
  const response = await previous.fetch(); // 從伺服器取得清桌前的真實桌次憑證。
  try {
    await button(pos, /完成清桌/).click();
    await visible(customer, '無法進入點餐');
    await rescan.click();
    await visible(customer, '桌號 A2');
  } finally {
    await previous.fulfill({ response });
  }
  assert.ok(await previous.request().response() === null, '較早發出的掃碼請求應被取消');
  await visible(customer, '已點紀錄 (0)');
  // 桌況查詢失敗時仍保留目前的顧客頁，重試成功才解除提示。
  await demo.route('**/api/pos/tables', /* 僅中斷展示外框的查詢 */ route =>
    route.request().frame() === demo.mainFrame() ? route.abort() : route.continue());
  await rescan.click();
  await visible(demo, '桌況讀取失敗，請重新選桌或掃碼。');
  await visible(customer, '桌號 A2');
  await demo.unroute('**/api/pos/tables');
  await rescan.click();
  await demo.getByRole('alert').waitFor({ state: 'hidden' });
  await visible(customer, '已點紀錄 (0)');
}

/**
 * 啟動瀏覽器執行角色測試，結束時確保關閉。
 * @param t Node 測試上下文
 * @param baseURL 受測站台根網址
 * @param manifest 建置入口清單
 * @param credentials 展示帳密，省略時使用測試帳號預設密碼
 */
export async function testRoles(t, baseURL, manifest, credentials) {
  // 整套角色測試共用的 Chromium 程序。
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),
  });
  try {
    await exerciseRoles(t, browser, baseURL, manifest, credentials);
  } finally {
    await browser.close();
  }
}

/**
 * 以獨立瀏覽器環境模擬不同角色和同桌裝置。
 * @param t 用來註冊各情境的測試上下文
 * @param browser 共用的瀏覽器程序
 * @param baseURL 被測系統的入口網址
 * @param manifest 用以辨認分頁資源的建置清單
 * @param credentials 各帳號對應的測試密碼
 */
async function exerciseRoles(t, browser, baseURL, manifest, credentials) {
  /**
   * 在指定工作台填入測試帳密。
   * @param page 員工頁面
   * @param username 要登入的帳號
   */
  async function login(page, username) {
    const password = credentials ? credentials[username] : '123456'; // 按環境選取的登入密碼。
    assert.ok(password, '缺少測試用員工密碼');
    await page.getByLabel('帳號').fill(username);
    await page.getByLabel('密碼').fill(password);
    await button(page, /^登入/).click();
  }

  // 由建置路徑反查動態入口名稱。
  const entries = new Map(Object.values(manifest)
    .filter(/* 只追蹤動態載入的分頁 */ chunk => chunk.isDynamicEntry)
    .map(/* 建立資源網址和元件名稱的對應 */ chunk => ['/' + chunk.file, chunk.name]));
  const requests = new Map(); // 各頁實際下載的程式區塊。
  const errors = []; // 供測試結尾核對的瀏覽器錯誤。

  // 每個情境結束即釋放它建立的裝置，避免舊工作台繼續接收下一個情境的即時通知。
  t.afterEach(async () => {
    // 先離開應用程式再關閉分頁，讓瀏覽器有機會正常結束 WebSocket。
    for (const page of requests.keys()) {
      if (!page.isClosed()) {
        await page.goto('about:blank');
        await page.close();
      }
    }
    requests.clear();
  });

  /**
   * 建立隔離頁面並記錄載入的分頁與錯誤。
   * @param path 要開啟的網址或站內路徑
   * @param mobile 是否模擬手機尺寸與觸控環境
   */
  async function open(path, mobile = false) {
    // 本次模擬裝置的獨立頁面。
    const page = await browser.newPage({
      baseURL,
      isMobile: mobile,
      hasTouch: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1600, height: 960 },
    });
    page.setDefaultTimeout(credentials ? 30_000 : 12_000);
    const loaded = new Set(); // 本頁已請求的動態入口集合。
    requests.set(page, loaded);
    // 記錄此頁真正下載的程式碼。
    page.on('request', request => {
      const entry = entries.get(new URL(request.url()).pathname); // 請求網址對應的分頁名稱。
      if (entry) {
        loaded.add(entry);
      }
    });
    // 收集瀏覽器執行錯誤。
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(path);
    return page;
  }

  await t.test('首頁與登入頁不預載工作台，錯誤職務無法載入後台', /* 核對授權前不會載入後台 */ async () => {
    const page = await open('/'); // 首次進入的角色入口頁。
    const adminLink = page.getByRole('link', { name: '老闆營運後台' }); // 通往老闆登入頁的連結。
    await adminLink.waitFor();
    assert.deepEqual([...requests.get(page)], []);
    await adminLink.click();
    await login(page, 'cashier');
    await visible(page, '此帳號沒有該工作台的權限');
    assert.deepEqual([...requests.get(page)], ['StaffGate']);
  });

  await t.test('分頁檔案下載失敗後，重新載入原頁能恢復登入和即時連線', /* 模擬分頁載入失敗後恢復 */ async () => {
    const page = await open('/kitchen'); // 模擬分頁下載失敗的廚房頁面。
    await page.route('**/assets/KitchenKdsPage-*.js', /* 只中止一次廚房程式碼下載 */ route => route.abort(), { times: 1 });
    await login(page, 'chef');
    await page.getByRole('alert').getByText(/頁面暫時無法顯示/).waitFor();
    await button(page, '重新載入頁面').click();
    await visible(page, '即時連線中');
    assert.equal(new URL(page.url()).pathname, '/kitchen');
    await button(page, '登出').click();
    await page.getByLabel('帳號').waitFor();
  });

  await t.test('顧客加點、廚房出餐、外場合併收款、老闆即時圖表與 CSV、清桌', /* 從點餐加點一路驗證到收款與清桌 */ async () => {
    const admin = await open('/admin'); // 老闆的營運後台頁面。
    await login(admin, 'boss');
    await visible(admin, '尚無時段資料');
    assert.deepEqual([...requests.get(admin)], ['StaffGate', 'AdminDashboardPage']);

    const kitchen = await open('/kitchen'); // 內場人員的出餐看板。
    await login(kitchen, 'chef');
    await visible(kitchen, '即時連線中');
    assert.deepEqual([...requests.get(kitchen)], ['StaffGate', 'KitchenKdsPage']);

    const pos = await open('/pos'); // 收銀員的外場工作台。
    await login(pos, 'cashier');
    await visible(pos, '即時同步中');
    if (credentials) {
      // 逐一確認各員工工作台的登入資訊。
      for (const page of [admin, kitchen, pos]) {
        const cookies = await page.context().cookies(); // 該瀏覽器環境實際保存的登入 Cookie。
        assert.ok(cookies.some(/* 確認登入 Cookie 的名稱 */ c => c.name.startsWith('pos_staff_') && c.secure && c.httpOnly && c.sameSite === 'Strict'));
      }
    }
    await button(pos, /B1/).click();
    await pos.getByRole('heading', { name: 'B1 桌', exact: true }).waitFor();
    assert.deepEqual([...requests.get(pos)], ['StaffGate', 'PosCashierPage']);
    const link = await scanTable(pos, 'B1'); // 清桌前解出的 B1 點餐連結。
    const customer = await open(link, true); // 從 QR Code 進站的手機顧客。
    await visible(customer, '桌號 B1');
    await customer.reload();
    await visible(customer, '桌號 B1');
    assert.ok(await customer.locator('html').evaluate(/* 檢查行動版是否超出畫面寬度 */ root => root.scrollWidth <= root.clientWidth));
    assert.deepEqual([...requests.get(customer)], ['CustomerOrderPage']);

    await button(admin, /菜單與庫存/).click();
    await admin.getByPlaceholder('例如：松露野菇燉飯').fill('測試紅茶');
    await admin.getByPlaceholder('240').fill('70');
    await button(admin, '上架新餐點').click();
    await visible(customer, '測試紅茶');
    await button(admin, '營運報表').click();

    // 分兩次下單的測試品項。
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
    const charts = Promise.withResolvers(); // 控制圖表載入時機以驗證分割效果。
    await admin.route('**/assets/SalesChart-*.js', /* 延後圖表下載以驗證其餘資料可用 */ async route => {
      await charts.promise;
      await route.continue();
    });
    try {
      await pos.getByPlaceholder('至少 350').fill('500');
      // 接受收款對話框。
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
    // 核對每日營收的報表資料列。
    const rows = admin.getByRole('table', { name: '每日明細' }).locator('tbody tr');
    assert.equal(await rows.count(), 90);
    assert.match(await rows.last().innerText(), /350/);
    // 匯出銷售資料的下載事件。
    const [download] = await Promise.all([
      admin.waitForEvent('download'),
      button(admin, /匯出營收明細/).click(),
    ]);
    const csv = await readFile(await download.path(), 'utf8'); // 從下載路徑讀出的報表原文。
    // 略過標題列後的各欄資料。
    const records = csv.split('\r\n').slice(1).map(/* 拆出每一列的欄位 */ line => line.split(','));
    assert.equal(records.length, 2);
    assert.ok(records.every(/* 確認每筆皆歸屬正確的收銀員 */ row => row[3] === 'cashier' && row[5] === 'CASH'));
    assert.equal(records.reduce(/* 加總匯出的金額欄 */ (sum, row) => sum + Number(row[6]), 0), 350);
    await button(pos, /完成清桌/).click();
    await visible(customer, '無法進入點餐');
    await button(pos, /完成清桌/).waitFor({ state: 'hidden' });
    const newLink = await scanTable(pos, 'B1'); // 清桌後更新的 B1 點餐連結。
    assert.ok(newLink !== link, '清桌後應產生不同的點餐碼');
    await customer.reload();
    await visible(customer, '無法進入點餐');
    await customer.goto(newLink);
    await visible(customer, '桌號 B1');
    await visible(customer, '已點紀錄 (0)');
    // 結束情境後逐一處理員工頁面。
    for (const page of [admin, kitchen, pos]) {
      await button(page, '登出').click();
      await page.getByLabel('帳號').waitFor();
    }
  });

  await t.test('三端分屏沿用收銀登入，切換桌號、送單與取消同步', /* 檢查展示頁三個工作台的同步 */ async () => {
    const demo = await open('/demo'); // 三端分屏展示入口。
    await login(demo, 'cashier');
    const customer = demo.frameLocator('iframe[title="Customer QR Ordering"]'); // 展示中的顧客框架。
    const kitchen = demo.frameLocator('iframe[title="Kitchen KDS"]'); // 展示中的內場框架。
    const pos = demo.frameLocator('iframe[title="POS Cashier"]'); // 展示中的外場框架。
    await login(kitchen, 'chef');
    await visible(kitchen, '即時連線中');
    await visible(pos, '即時同步中');
    await button(demo, 'A2').click();
    await visible(customer, '桌號 A2');
    await button(pos, /A2/).click();
    await order(customer, '松露薯條');
    await button(kitchen, '開始製作').waitFor();
    // 同意取消測試訂單。
    demo.once('dialog', dialog => dialog.accept());
    await button(pos, '取消整單').click();
    await visible(customer, '已取消');
    await button(kitchen, '開始製作').waitFor({ state: 'hidden' });
    await rescanAfterClear(demo, pos, customer);
    assert.deepEqual(requests.get(demo), new Set([
      'StaffGate', 'LiveSplitDemoPage', 'KitchenKdsPage', 'PosCashierPage', 'CustomerOrderPage',
    ]));
    await demo.getByRole('link', { name: '前往老闆報表' }).click();
    await visible(demo, '老闆管理後台登入');
    assert.ok(!requests.get(demo).has('AdminDashboardPage'));
  });
  await t.test('老闆維護菜單，手機自訂兩種規格，調價核對、出餐、收款與對帳', /* 串接菜單異動、客製點餐和營收對帳 */ async () => {
    const admin = await open('/admin'); // 老闆的營運後台頁面。
    await login(admin, 'boss');
    await setupMenu(admin);
    const pos = await open('/pos'); // 收銀員的外場工作台。
    await login(pos, 'cashier');
    await button(pos, /A1/).click();
    const customer = await open(await scanTable(pos, 'A1'), true); // 點選自訂規格的手機顧客。
    const kitchen = await open('/kitchen'); // 內場人員的出餐看板。
    await login(kitchen, 'chef');
    await visible(kitchen, '即時連線中');
    await orderCustomTea(customer, admin);
    await finishTea({ admin, customer, kitchen, pos });
  });
  await t.test('分站接單、售完同步、跨桌彙總與全部備齊後出餐結帳', /* 驗證不同廚房站別的協作 */ async () => {
    await kitchenWorkflow({ open, login });
  });
  await t.test('兩支手機同桌點餐，外場移桌並換碼，廚房同步新桌號', /* 檢查兩支手機移桌後的訂單歸屬 */ async () => {
    const pos = await open('/pos'); // 負責移桌的外場人員。
    await login(pos, 'cashier');
    await button(pos, /B1/).click();
    await pos.getByLabel('用餐人數', { exact: true }).fill('2');
    await button(pos, '開桌').click();
    await button(pos, '更新人數').waitFor();
    const link = await scanTable(pos, 'B1'); // 同桌兩支手機共用的點餐入口。
    const first = await open(link, true); // 第一位顧客的手機。
    const second = await open(link, true); // 第二位顧客的手機。
    const kitchen = await open('/kitchen'); // 核對移桌結果的廚房看板。
    await login(kitchen, 'chef');
    await visible(kitchen, '即時連線中');
    // 分別使用兩個稱呼與餐點建立同桌訂單。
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
    // 接受桌次異動。
    pos.once('dialog', dialog => dialog.accept());
    await button(pos, '確認移桌').click();
    await visible(first, '無法進入點餐');
    await visible(second, '無法進入點餐');
    await button(pos, /A2/).click();
    await kitchen.getByRole('heading', { name: 'A2', exact: true }).first().waitFor();
    const newPhone = await open(await scanTable(pos, 'A2'), true); // 掃描新桌碼進入的顧客頁。
    await button(newPhone, /已點紀錄/).click();
    await visible(newPhone, '本桌未結帳 NT$ 210');
    // 逐一核對移桌後的點餐人。
    for (const label of ['小明','小美']) {
      const ticket = pos.getByText('點餐人 · ' + label); // 外場依稱呼辨識的訂單。
      await ticket.waitFor();
      // 確認測試中的外場操作。
      pos.once('dialog', dialog => dialog.accept());
      await ticket.locator('..').getByRole('button', { name: '取消整單' }).click();
      await ticket.waitFor({ state: 'hidden' });
    }
    await button(pos, /完成清桌/).click();
    await visible(newPhone, '無法進入點餐');
  });

  /**
   * 讓 B1 手機點餐、廚房製作、外場送餐，預填各 50 元的現金和信用卡後改為全額折抵。
   * @param pos 已開班且停在帳務頁的收銀工作台
   */
  async function prepareSplit(pos) {
    await button(pos, '返回收銀').click();
    await button(pos, /B1/).click();
    const phone = await open(await scanTable(pos, 'B1'), true); // 本次分帳訂單的手機顧客。
    const kitchen = await open('/kitchen'); // 內場人員的出餐看板。
    await login(kitchen, 'chef');
    await order(phone, '松露薯條');
    await button(kitchen, '開始製作').click();
    await button(kitchen, '製作完成').click();
    await button(pos, '確認送餐').click();
    await button(pos, '折抵與分帳').click();
    await pos.getByLabel('折抵金額').fill('20');
    await button(pos, '平均分配').click();
    await pos.getByLabel('第 2 筆方式').selectOption('CARD');
    await pos.getByLabel('折抵金額').fill('120');
    await visible(pos, '折抵後應收 NT$ 0');
    return phone;
  }

  await t.test('開班、折抵、平均分帳混合收款、查收據、退款及交班', /* 驗證混合收款及跨裝置退款和交班通知 */ async () => {
    const pos = await open('/pos'); // 負責折抵、分帳及退款的收銀頁。
    await login(pos, 'cashier');
    await button(pos, '交班與收據').click();
    const secondPos = await open('/pos'); // 同一收銀員在另一台裝置開啟帳務頁，等待班次同步。
    await login(secondPos, 'cashier');
    await visible(secondPos, '即時同步中');
    await button(secondPos, '交班與收據').click();
    await visible(secondPos, '尚未開班');
    await pos.getByLabel('開班備用金').fill('500');
    await button(pos, '確認開班').click();
    await visible(pos, '應有現金 NT$ 500');
    await visible(secondPos, '應有現金 NT$ 500');
    const phone = await prepareSplit(pos); // 改回部分折抵，驗證原來兩筆分帳仍可使用。
    await pos.getByLabel('折抵金額').fill('20');
    await visible(pos, '折抵後應收 NT$ 100');
    // 第二台收到收款通知時，讓第一次重讀失敗，確認不能沿用開班時的金額。
    await secondPos.route('**/api/pos/finance', /* 中止這一次帳務查詢 */ route => route.abort(), { times: 1 });
    // 接受分帳收款。
    pos.once('dialog', d => d.accept());
    await button(pos, '確認分帳收款').click();
    await visible(pos, '結帳完成收據（合併 1 筆訂單）');
    await button(pos, /完成清桌/).click();
    await visible(phone, '無法進入點餐');
    await button(pos, '交班與收據').click();
    await visible(pos, '應有現金 NT$ 550');
    const failedRead = secondPos.getByRole('alert'); // 查詢失敗時顯示的重試提示。
    await failedRead.waitFor();
    assert.equal(await button(secondPos, '確認交班').isVisible(), false, '帳務過期時應停止交班');
    assert.equal(await secondPos.getByText('應有現金 NT$ 500', { exact: true }).isVisible(), false);
    await button(secondPos, '重新讀取帳務').click();
    await visible(secondPos, '應有現金 NT$ 550');
    await failedRead.waitFor({ state: 'hidden' });
    const count = secondPos.getByLabel('實際盤點'); // 第二台已盤點，第一台接著才退款。
    await count.fill('550');
    await pos.locator('summary').filter({ hasText: 'B1' }).first().click();
    await pos.getByLabel('退款原因').fill('客訴退款');
    // 同意整筆退款。
    pos.once('dialog', d => d.accept());
    await button(pos, '整筆退款').click();
    await visible(pos, '應有現金 NT$ 500');
    await visible(secondPos, '應有現金 NT$ 500');
    assert.equal(await count.inputValue(), '', '退款同步後必須清除舊的盤點金額');
    await visible(secondPos, '應有現金已變更，請重新盤點。');
    assert.ok(await button(secondPos, '確認交班').isDisabled());
    // 重新盤點後仍允許如實登錄短少的一元。
    await count.fill('499');
    await button(secondPos, '確認交班').click();
    await visible(pos, '交班差額 NT$ -1');
    await visible(secondPos, '交班差額 NT$ -1');
  });
  await t.test('分帳改全額折抵，零元收據可查，清桌及交班不增加現金', /* 核對隱藏的分帳金額不會入帳 */ async () => {
    const pos = await open('/pos'); // 在獨立的班次驗證全額折抵。
    await login(pos, 'cashier');
    await button(pos, '交班與收據').click();
    await pos.getByLabel('開班備用金').fill('500');
    await button(pos, '確認開班').click();
    await visible(pos, '應有現金 NT$ 500');
    const phone = await prepareSplit(pos); // 先分帳再把 120 元全部折抵。
    assert.ok(await button(pos, '確認分帳收款').isEnabled(), '全額折抵後不應被隱藏的舊分帳金額擋住');
    // 確認分帳收款後，取得這次交易的收據編號，避免誤查同桌其他收據。
    pos.once('dialog', dialog => dialog.accept());
    const [checkout] = await Promise.all([
      pos.waitForResponse('**/api/pos/tables/*/checkout'),
      button(pos, '確認分帳收款').click(),
    ]);
    assert.equal(checkout.status(), 200);
    const { receipt } = await checkout.json(); // 用此次實收金額和正式編號核對收據。
    assert.equal(receipt.amountPaid, 0);
    await visible(pos, '結帳完成收據（合併 1 筆訂單）');
    await visible(pos, '應付總額（折抵 120）');
    await visible(pos, '現金 0');
    await visible(phone, '本桌已結帳，感謝您的光臨！目前僅供查看。');
    await button(pos, /完成清桌/).click();
    await visible(phone, '無法進入點餐');
    await button(pos, '交班與收據').click();
    await visible(pos, '應有現金 NT$ 500');
    await pos.getByText(`#${receipt.id} · B1 桌 · NT$ 0`, { exact: true }).click();
    await visible(pos, '折抵 120 · 現金 0 · 找零 0');
    await pos.getByLabel('實際盤點').fill('500');
    await button(pos, '確認交班').click();
    await visible(pos, '交班差額 NT$ 0');
  });
  await t.test('老闆新增廚房員工，停權同步登出並保留收款和帳號異動紀錄', /* 確認停權後立即失去存取資格 */ async () => {
    const admin = await open('/admin'); // 管理員工權限的老闆頁面。
    await login(admin, 'boss');
    await button(admin, '員工與紀錄').click();
    await visible(admin, '客訴退款');
    const password = randomUUID(); // 只供本次測試員工使用的隨機密碼。
    await admin.getByLabel('員工帳號').fill('test-crew');
    await admin.getByLabel('員工姓名').fill('小冬');
    await admin.getByLabel('員工職務').selectOption('KITCHEN');
    await admin.getByLabel('登入密碼').fill(password);
    await button(admin, '建立員工').click();
    await button(admin, '編輯 test-crew').click();
    const kitchen = await open('/kitchen'); // 測試員工停權時的內場頁面。
    await kitchen.getByLabel('帳號').fill('test-crew');
    await kitchen.getByLabel('密碼').fill(password);
    await button(kitchen, /^登入/).click();
    await visible(kitchen, '即時連線中');
    await admin.getByLabel('啟用帳號').uncheck();
    await button(admin, '儲存員工').click();
    await visible(kitchen, '此工作台已登出或登入已到期，請重新登入');
    await visible(admin, '小冬 · KITCHEN · 停用');
  });
  await t.test('老闆綁定薯條配方，手機點走最後一份，外場取消後食材和可售量同步恢復', /* 驗證配方缺料與取消回補同步 */ async () => {
    const admin = await open('/admin'); // 維護食材與配方的老闆頁面。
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
    const pos = await open('/pos'); // 驗證取消回補的外場工作台。
    await login(pos, 'cashier');
    await button(pos, /B1/).click();
    const phone = await open(await scanTable(pos, 'B1'), true); // 點走最後一份餐點的手機頁面。
    await visible(phone, '限量剩 1 份');
    await order(phone, '松露薯條');
    await visible(admin, '0 g');
    await visible(admin, '需補貨');
    // 同意取消最後一份訂單。
    pos.once('dialog', d => d.accept());
    await button(pos, '取消整單').click();
    await visible(admin, '150 g');
    await visible(admin, '取消未開工餐點');
    await phone.reload();
    await visible(phone, '限量剩 1 份');
    await button(pos, /完成清桌/).click();
    await visible(phone, '無法進入點餐');
  });
  await t.test('進階分析核對折抵、退款、圖表、成本缺值和不同區間 CSV', /* 比對進階分析、成本缺值與匯出結果 */ async () => {
    const admin = await open('/admin'); // 核對成本和營收的進階分析頁面。
    await login(admin, 'boss');
    await button(admin, '進階分析').click();
    await visible(admin, '淨營收 NT$ 788');
    await visible(admin, '完整成本 0 / 5 單');
    await visible(admin, '尚無完整配方的結帳紀錄');
    await admin.getByRole('figure', { name: '各站平均處理秒數' }).getByText('炸台').waitFor();
    // 依次測試不同長度的報表區間。
    for (const days of [30, 90]) {
      await button(admin, `近 ${days} 天`).click();
      await visible(admin, '淨營收 NT$ 788');
      // 該區間匯出的檔案。
      const [download] = await Promise.all([
        admin.waitForEvent('download'), button(admin, '匯出分析 CSV').click(),
      ]);
      const csv = await readFile(await download.path(), 'utf8'); // 核對區間、金額及成本的匯出文字。
      assert.ok(csv.includes(`分析天數,${days}`));
      // 加入全額折抵的薯條後，銷售原價及折抵各增加 120 元，淨營收不變。
      assert.ok(csv.includes('折抵前銷售額,1028'));
      assert.ok(csv.includes('折抵金額,140'));
      assert.ok(csv.includes('退款金額,100'));
      assert.ok(csv.includes('淨營收,788'));
      assert.ok(csv.includes('食材毛利,\r\n'));
      assert.ok(csv.includes('炸台,'));
    }
  });
  assert.equal(browser.contexts().length, 0, '所有測試裝置都應在各自的情境結束後關閉');
  assert.deepEqual(errors, []);
}
