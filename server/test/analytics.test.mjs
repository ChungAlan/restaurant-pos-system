import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { startServer, base, pool, api, sql, loginAs } from './environment.mjs';

const now = '2024-03-01 10:30:00'; // 跨閏日情境下固定的台北當地時間。
/**
 * 將固定台北時間轉成可比對的 Unix 秒數。
 * @param time 測試使用的日期和時間字串
 */
const seconds = time => Date.parse(time.replace(' ', 'T') + '+08:00') / 1000;
let token;

// 固定時鐘重現台北日期邊界。
before(async () => {
  // 餐廳在台灣，MySQL 刻意使用 UTC。固定資料庫時鐘讓測試能跨閏日及跨年重跑。
  await startServer('UTC');
  // 每條新連線使用相同測試時間。
  pool.on('connection', connection => {
    connection.query('SET timestamp = ?', [seconds(now)]);
  });
  // 用來確認測試資料庫與時鐘設定的結果。
  const [clock] = await sql('SELECT DATABASE() AS db, UNIX_TIMESTAMP() AS ts, HOUR(NOW()) AS hour');
  assert.match(clock.db, /^pos_test_[a-f0-9]{32}$/);
  assert.equal(clock.ts, seconds(now));
  assert.equal(clock.hour, 2);
  token = await loginAs('boss');
});

// 每個案例先確認資料庫名稱再清除測試交易。
beforeEach(async () => {
  assert.match((await sql('SELECT DATABASE() AS db'))[0].db, /^pos_test_[a-f0-9]{32}$/);
  await sql('DELETE FROM payments');
  await sql('DELETE FROM orders');
});

/**
 * 建立有指定付款時間與明細的測試交易。
 * @param no 訂單顯示編號
 * @param time 結帳時間
 * @param amount 測試金額，單位為分，寫入資料庫時才換算成元
 * @param options 覆寫狀態、支付方式與明細等條件
 */
async function sale(no, time, amount, options = {}) {
  // 測試銷售的交易條件與預設值。
  const { status = 'PAID', method = 'CARD', cashier = 3, created = time, change = 0,
    lines = [[1, amount, 1]], paid = true } = options;
  // 付款與餐點能分別設定來測試差額，透過新單編號把兩者關聯起來。
  const order = await sql(
    `INSERT INTO orders (order_no, table_id, session_token, status, total_amount, created_at)
     VALUES (?, 1, 'report-test', ?, ?, FROM_UNIXTIME(?))`, [no, status, amount / 100, seconds(created)]
  );
  // 各明細的餐點、單價、份數與進度。
  for (const [menuId, price, quantity, lineStatus = 'SERVED', name = '餐點' + menuId] of lines) {
    await sql(
      `INSERT INTO order_items (order_id, menu_item_id, item_name_snapshot, unit_price_snapshot, quantity, status)
       VALUES (?, ?, ?, ?, ?, ?)`, [order.insertId, menuId, name, price / 100, quantity, lineStatus]
    );
  }
  if (paid) {
    await sql(
      `INSERT INTO payments (order_id, cashier_id, method, amount_due, amount_paid, change_given, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, FROM_UNIXTIME(?))`,
      [order.insertId, cashier, method, amount / 100, (amount + change) / 100, change / 100, seconds(time)]
    );
  }
}

/**
 * 查詢營收報表並核對成功狀態。
 * @param days 要查詢的天數，預設七天
 */
async function report(days = 7) {
  // 管理員取得的營收報表回應。
  const response = await api('/admin/analytics?days=' + days, undefined, 'GET', token);
  assert.equal(response.status, 200);
  return response.data;
}

/**
 * 取得原始匯出回應以檢查狀態碼及標頭。
 * @param days 日期範圍天數
 * @param snapshot 預期的報表版本
 */
const download = (days, snapshot) => fetch(base + '/api/admin/analytics/export?days=' + days +
  (snapshot ? '&snapshot=' + snapshot : ''), { headers: { Authorization: 'Bearer ' + token } });

/**
 * 檢查 CSV 回應和檔頭後讀出文字。
 * @param days 匯出日數
 * @param snapshot 檢查資料有無改變的版本
 */
async function csv(days, snapshot) {
  const res = await download(days, snapshot); // 尚未解碼的下載回應。
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv.*utf-8/i);
  const raw = Buffer.from(await res.arrayBuffer()); // 供核對 UTF-8 檔頭的原始位元組。
  assert.equal(raw.subarray(0, 3).toString('hex'), 'efbbbf');
  return raw.subarray(3).toString('utf8');
}

// 驗證空資料補零及無效區間。
test('無交易時預設七天，所有日期與 24 小時補零，CSV 只含標題，拒絕無效區間', async () => {
  const { data } = await api('/admin/analytics', undefined, 'GET', token); // 無交易時的預設報表。
  assert.equal(data.days, 7);
  assert.deepEqual(data.kpi, { totalRevenue: 0, paidOrderCount: 0, avgOrderValue: 0, totalItemsSold: 0 });
  assert.equal(data.dailyRevenue.length, 7);
  assert.equal(data.hourlyDistribution.length, 24);
  assert.ok([...data.dailyRevenue, ...data.hourlyDistribution].every(/* 逐列確認沒有殘留金額或筆數 */ r => r.orderCount === 0 && r.revenue === 0));
  assert.deepEqual(data.paymentMethods, []);
  assert.deepEqual(data.topItems, []);
  assert.deepEqual(data.cashiers, []);
  assert.equal((await csv(7)).split('\r\n').length, 1);
  // 逐一測試不支援的區間輸入。
  for (const days of ['0', '8', '7.5', '', '90&days=7']) {
    assert.equal((await api('/admin/analytics?days=' + days, undefined, 'GET', token)).status, 400);
    assert.equal((await download(days)).status, 400);
  }
});

// 確認跨年、閏日和午夜的納入規則。
test('近 7、30、90 天含今日，台灣午夜前一秒、跨年、跨閏日及未來付款皆按同一邊界篩選', async () => {
  // 用來區隔時間邊界的測試單號與付款時間。
  for (const [name, time] of [
    ['before90', '2023-12-02 23:59:59'], ['start90', '2023-12-03 00:00:00'],
    ['before30', '2024-01-31 23:59:59'], ['start30', '2024-02-01 00:00:00'],
    ['before7', '2024-02-23 23:59:59'], ['start7', '2024-02-24 00:00:00'],
    ['leap', '2024-02-29 23:59:59'], ['midnight', '2024-03-01 00:00:00'],
    ['now', now], ['future', '2024-03-01 10:30:01'], ['tomorrow', '2024-03-02 00:00:00'],
  ]) {
    await sale(name, time, 123);
  }
  const week = ['now', 'midnight', 'leap', 'start7']; // 近七天應包含的訂單。
  const month = [...week, 'before7', 'start30']; // 近三十天額外涵蓋的訂單。
  // 各區間預期起始日與有效單號。
  for (const [days, start, orders] of [
    [7, '2024-02-24', week], [30, '2024-02-01', month], [90, '2023-12-03', [...month, 'before30', 'start90']],
  ]) {
    const data = await report(days); // 目前天數的報表快照。
    assert.deepEqual(data.period, { startDate: start, endDate: '2024-03-01', asOf: now, timeZone: 'Asia/Taipei' });
    assert.equal(data.dailyRevenue.length, days);
    assert.equal(new Set(data.dailyRevenue.map(/* 取出日期軸供核對 */ d => d.date)).size, days);
    assert.equal(data.dailyRevenue[0].date, start);
    assert.deepEqual(data.dailyRevenue.at(-2), { date: '2024-02-29', orderCount: 1, revenue: 1.23 });
    assert.deepEqual(data.dailyRevenue.at(-1), { date: '2024-03-01', orderCount: 2, revenue: 2.46 });
    assert.equal(data.kpi.paidOrderCount, orders.length);
    assert.equal(data.kpi.totalRevenue, orders.length * 123 / 100);
    assert.equal(data.kpi.totalItemsSold, orders.length);
    // 同一份報表匯出的交易明細。
    const exported = (await csv(days, data.snapshot)).split('\r\n').slice(1).map(/* 拆解簡單測試列的各欄 */ line => line.split(','));
    assert.deepEqual(exported.map(/* 比對匯出訂單編號 */ row => row[1]), orders);
    assert.equal(exported.at(-1)[0], start + ' 00:00:00');
    assert.equal(exported[0][0], now);
  }
});

// 檢查不同統計維度的金額與筆數一致。
test('跨日結帳、多明細、找零、取消和未付單，KPI、圖表、收銀員、每列 CSV 同額', async () => {
  await sale('cash', '2024-02-24 00:00:00', 3005, {
    created: '2024-02-23 21:55:00', method: 'CASH', change: 1995,
    lines: [[1, 1000, 2], [2, 1005, 1], [3, 100, 5, 'CANCELLED']],
  });
  await sale('card', '2024-02-29 23:59:59', 1000, { lines: [[1, 500, 2]], cashier: null });
  await sale('line', '2024-02-29 23:59:59', 1000, { method: 'LINE_PAY', lines: [[4, 1000, 1]] });
  await sale('cancelled', now, 90000, { status: 'CANCELLED' });
  await sale('unpaid', now, 77000, { status: 'SERVED', paid: false });
  await sale('no-payment', now, 92000, { paid: false });
  const data = await report(); // 合併跨日、取消與未付款案例的統計結果。
  assert.deepEqual(data.kpi, { totalRevenue: 50.05, paidOrderCount: 3, avgOrderValue: 16.68, totalItemsSold: 6 });
  assert.deepEqual(data.reconciliation, { mismatchCount: 0, itemDifference: 0 });
  assert.deepEqual(data.hourlyDistribution.filter(/* 只取實際有成交的時段 */ h => h.orderCount > 0), [
    { hour: '00:00', orderCount: 1, revenue: 30.05 },
    { hour: '23:00', orderCount: 2, revenue: 20 },
  ]);
  assert.deepEqual(data.topItems.map(/* 抽取熱銷品項統計 */ item => [item.menuItemId, item.totalQty, item.totalRevenue]),
    [[1, 4, 30], [2, 1, 10.05], [4, 1, 10]]);
  assert.deepEqual(data.cashiers.map(/* 抽取收銀員的交易結果 */ r => [r.id, r.orderCount, r.revenue]), [[3, 2, 40.05], [null, 1, 10]]);
  assert.deepEqual(data.paymentMethods.map(/* 對照付款方式和金額 */ r => [r.method, r.totalAmount, r.percent]),
    [['CASH', 30.05, 60], ['LINE_PAY', 10, 20], ['CARD', 10, 20]]);
  // 從日期、時段和收銀員三種角度交叉核算。
  for (const group of [data.dailyRevenue, data.hourlyDistribution, data.cashiers]) {
    assert.equal(group.reduce(/* 以整數分比對各組營收合計 */ (sum, row) => sum + Math.round(row.revenue * 100), 0), 5005);
    assert.equal(group.reduce(/* 核對交易總數 */ (sum, row) => sum + row.orderCount, 0), 3);
  }
  const contents = await csv(7, data.snapshot); // 帶入同版快照下載的營收內容。
  const lines = contents.split('\r\n'); // 依標準換行拆出的匯出紀錄。
  assert.equal(lines.length, 4);
  assert.equal(lines[1], '2024-02-29 23:59:59,line,A1,cashier,小美收銀,LINE_PAY,10.00,10.00,0.00,10.00,0.00,10.00,10.00,0.00,0.00');
  assert.equal(lines[2], '2024-02-29 23:59:59,card,A1,,未記錄,CARD,10.00,10.00,0.00,10.00,0.00,10.00,10.00,0.00,0.00');
  assert.equal(lines[3], '2024-02-24 00:00:00,cash,A1,cashier,小美收銀,CASH,30.05,50.00,19.95,30.05,0.00,30.05,30.05,0.00,0.00');
});

// 驗證零元、進位、版本差異和付款差額。
test('零元訂單、平均值半分進位、佔比加總、同秒新單與帳務差額', async () => {
  await sale('free', now, 0);
  const zero = await report(); // 只有零元交易時的統計值。
  assert.equal(zero.paymentMethods[0].percent, 0);
  assert.equal(zero.kpi.paidOrderCount, 1);
  await sale('one', now, 201, { method: 'CASH' });
  assert.equal((await report()).kpi.avgOrderValue, 1.01);
  assert.equal((await download(7, zero.snapshot)).status, 409);
  await sale('two', now, 201, { method: 'CARD' });
  await sale('three', now, 201, { method: 'LINE_PAY', lines: [[1, 190, 1]] });
  const data = await report(); // 包含尾差與金額不一致的測試報表。
  assert.deepEqual(data.paymentMethods.map(/* 擷取占比檢查總和 */ r => r.percent).sort(), [33.3, 33.3, 33.4]);
  assert.equal(data.kpi.totalRevenue, 6.03);
  assert.deepEqual(data.reconciliation, { mismatchCount: 1, itemDifference: 0.11 });
  assert.match(await csv(7, data.snapshot), /2\.01,2\.01,0\.00,1\.90,0\.11,2\.01/);
});

// 驗證排行榜上限、同名品項和歷史價格。
test('熱銷只列前八名，同名不同品項分開、同一品項調價後仍依各筆單價計算', async () => {
  const ids = []; // 用來識別同名品項的餐點編號清單。
  for (let i = 0; i < 10; i++) {
    // 新建排行榜品項的資料庫結果。
    const inserted = await sql(
      "INSERT INTO menu_items (category_id, name, price) VALUES (1, '測試餐點', 999)"
    );
    ids.push(inserted.insertId);
  }
  await sale('first-price', '2024-02-28 23:00:00', 150, {
    lines: [[ids[0], 75, 2, 'SERVED', '早期名稱']],
  });
  await sale('new-price', '2024-03-01 00:00:00', 125, {
    lines: [[ids[0], 125, 1, 'SERVED', '今日特餐']],
  });
  for (let i = 1; i < ids.length; i++) {
    const price = i === 2 ? 200 : 100; // 控制同銷量時排序的售價。
    await sale('item-' + i, now, price, { lines: [[ids[i], price, 1, 'SERVED', '今日特餐']] });
  }
  const data = await report(); // 用來比對前八名的實際排行榜。
  assert.equal(data.topItems.length, 8);
  assert.deepEqual(data.topItems.map(/* 依編號核對排序結果 */ row => row.menuItemId), [ids[0], ids[2], ids[1], ...ids.slice(3, 8)]);
  assert.deepEqual(data.topItems[0], { menuItemId: ids[0], name: '今日特餐', totalQty: 3, totalRevenue: 2.75 });
  assert.equal(data.kpi.totalItemsSold, 12);
  assert.equal(data.kpi.totalRevenue, 12.75);
  assert.equal(data.kpi.paidOrderCount, 11);
  assert.equal((await csv(7, data.snapshot)).split('\r\n').length, 12);
});

// 驗證 CSV 特殊字元和公式防護。
test('CSV 保留時間、中文、逗號、換行與引號，文字欄位不執行試算表公式', async () => {
  await sql('INSERT INTO users (username, password_hash, display_name, role) VALUES (?, ?, ?, ?)',
    ['=1+1', 'disabled-test-account', '夜班,"小美"\r\n外場', 'CASHIER']);
  // 名稱含公式前綴的測試員工。
  const [staff] = await sql("SELECT id FROM users WHERE username = '=1+1'");
  await sale('text', now, 1234, { cashier: staff.id });
  const content = await csv(7); // 含特殊文字和引號的 CSV 原文。
  assert.ok(content.includes(`2024-03-01 10:30:00,text,A1,'=1+1,"夜班,""小美""\r\n外場",CARD,12.34`));
  const res = await download(7); // 用來驗證下載標頭的原始回應。
  assert.match(res.headers.get('content-disposition'), /restaurant-revenue-2024-02-24_2024-03-01.csv/);
});

// 核對展示 SQL 的歷史訂單及付款。
test('歷史展示 SQL 每張單的明細、訂單與付款相符，五單共 3535 元', async () => {
  const { dbConfig } = await import('../src/dbConfig.ts'); // 隔離測試用的連線設定。
  assert.match(dbConfig.database, /^pos_test_[a-f0-9]{32}$/);
  // 允許執行整份示範 SQL 的獨立連線。
  const connection = await mysql.createConnection({ ...dbConfig, multipleStatements: true });
  try {
    await connection.query('SET timestamp = ?', [seconds(now)]);
    await connection.query(await readFile(new URL('../sql/demo_history.sql', import.meta.url), 'utf8'));
  } finally {
    await connection.end();
  }
  const data = await report(); // 匯入示範交易後的核對報表。
  assert.equal(data.kpi.paidOrderCount, 5);
  assert.equal(data.kpi.totalRevenue, 3535);
  assert.deepEqual(data.reconciliation, { mismatchCount: 0, itemDifference: 0 });
  assert.equal(data.topItems.reduce(/* 累計排行榜中的銷售金額 */ (sum, item) => sum + item.totalRevenue, 0), 3535);
});
