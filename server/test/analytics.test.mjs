import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { startServer, base, pool, api, sql, loginAs } from './environment.mjs';

const now = '2024-03-01 10:30:00';
const seconds = time => Date.parse(time.replace(' ', 'T') + '+08:00') / 1000;
let token;

before(async () => {
  // 餐廳在台灣，MySQL 刻意使用 UTC。固定資料庫時鐘讓測試能跨閏日及跨年重跑。
  await startServer('UTC');
  pool.on('connection', connection => {
    connection.query('SET timestamp = ?', [seconds(now)]);
  });
  const [clock] = await sql('SELECT DATABASE() AS db, UNIX_TIMESTAMP() AS ts, HOUR(NOW()) AS hour');
  assert.match(clock.db, /^pos_test_[a-f0-9]{32}$/);
  assert.equal(clock.ts, seconds(now));
  assert.equal(clock.hour, 2);
  token = await loginAs('boss');
});

beforeEach(async () => {
  assert.match((await sql('SELECT DATABASE() AS db'))[0].db, /^pos_test_[a-f0-9]{32}$/);
  await sql('DELETE FROM payments');
  await sql('DELETE FROM orders');
});

async function sale(no, time, amount, options = {}) {
  const { status = 'PAID', method = 'CARD', cashier = 3, created = time, change = 0,
    lines = [[1, amount, 1]], paid = true } = options;
  // 測試金額統一用分，付款與餐點可以獨立設定以驗證差額。
  const order = await sql(
    `INSERT INTO orders (order_no, table_id, session_token, status, total_amount, created_at)
     VALUES (?, 1, 'report-test', ?, ?, FROM_UNIXTIME(?))`, [no, status, amount / 100, seconds(created)]
  );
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

async function report(days = 7) {
  const response = await api('/admin/analytics?days=' + days, undefined, 'GET', token);
  assert.equal(response.status, 200);
  return response.data;
}

const download = (days, snapshot) => fetch(base + '/api/admin/analytics/export?days=' + days +
  (snapshot ? '&snapshot=' + snapshot : ''), { headers: { Authorization: 'Bearer ' + token } });

async function csv(days, snapshot) {
  const res = await download(days, snapshot);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv.*utf-8/i);
  const raw = Buffer.from(await res.arrayBuffer());
  assert.equal(raw.subarray(0, 3).toString('hex'), 'efbbbf');
  return raw.subarray(3).toString('utf8');
}

test('無交易時預設七天，所有日期與 24 小時補零，CSV 只含標題，拒絕無效區間', async () => {
  const { data } = await api('/admin/analytics', undefined, 'GET', token);
  assert.equal(data.days, 7);
  assert.deepEqual(data.kpi, { totalRevenue: 0, paidOrderCount: 0, avgOrderValue: 0, totalItemsSold: 0 });
  assert.equal(data.dailyRevenue.length, 7);
  assert.equal(data.hourlyDistribution.length, 24);
  assert.ok([...data.dailyRevenue, ...data.hourlyDistribution].every(r => r.orderCount === 0 && r.revenue === 0));
  assert.deepEqual(data.paymentMethods, []);
  assert.deepEqual(data.topItems, []);
  assert.deepEqual(data.cashiers, []);
  assert.equal((await csv(7)).split('\r\n').length, 1);
  for (const days of ['0', '8', '7.5', '', '90&days=7']) {
    assert.equal((await api('/admin/analytics?days=' + days, undefined, 'GET', token)).status, 400);
    assert.equal((await download(days)).status, 400);
  }
});

test('近 7、30、90 天含今日，台灣午夜前一秒、跨年、跨閏日及未來付款皆按同一邊界篩選', async () => {
  for (const [name, time] of [
    ['before90', '2023-12-02 23:59:59'], ['start90', '2023-12-03 00:00:00'],
    ['before30', '2024-01-31 23:59:59'], ['start30', '2024-02-01 00:00:00'],
    ['before7', '2024-02-23 23:59:59'], ['start7', '2024-02-24 00:00:00'],
    ['leap', '2024-02-29 23:59:59'], ['midnight', '2024-03-01 00:00:00'],
    ['now', now], ['future', '2024-03-01 10:30:01'], ['tomorrow', '2024-03-02 00:00:00'],
  ]) {
    await sale(name, time, 123);
  }
  const week = ['now', 'midnight', 'leap', 'start7'];
  const month = [...week, 'before7', 'start30'];
  for (const [days, start, orders] of [
    [7, '2024-02-24', week], [30, '2024-02-01', month], [90, '2023-12-03', [...month, 'before30', 'start90']],
  ]) {
    const data = await report(days);
    assert.deepEqual(data.period, { startDate: start, endDate: '2024-03-01', asOf: now, timeZone: 'Asia/Taipei' });
    assert.equal(data.dailyRevenue.length, days);
    assert.equal(new Set(data.dailyRevenue.map(d => d.date)).size, days);
    assert.equal(data.dailyRevenue[0].date, start);
    assert.deepEqual(data.dailyRevenue.at(-2), { date: '2024-02-29', orderCount: 1, revenue: 1.23 });
    assert.deepEqual(data.dailyRevenue.at(-1), { date: '2024-03-01', orderCount: 2, revenue: 2.46 });
    assert.equal(data.kpi.paidOrderCount, orders.length);
    assert.equal(data.kpi.totalRevenue, orders.length * 123 / 100);
    assert.equal(data.kpi.totalItemsSold, orders.length);
    const exported = (await csv(days, data.snapshot)).split('\r\n').slice(1).map(line => line.split(','));
    assert.deepEqual(exported.map(row => row[1]), orders);
    assert.equal(exported.at(-1)[0], start + ' 00:00:00');
    assert.equal(exported[0][0], now);
  }
});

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
  const data = await report();
  assert.deepEqual(data.kpi, { totalRevenue: 50.05, paidOrderCount: 3, avgOrderValue: 16.68, totalItemsSold: 6 });
  assert.deepEqual(data.reconciliation, { mismatchCount: 0, itemDifference: 0 });
  assert.deepEqual(data.hourlyDistribution.filter(h => h.orderCount > 0), [
    { hour: '00:00', orderCount: 1, revenue: 30.05 },
    { hour: '23:00', orderCount: 2, revenue: 20 },
  ]);
  assert.deepEqual(data.topItems.map(item => [item.menuItemId, item.totalQty, item.totalRevenue]),
    [[1, 4, 30], [2, 1, 10.05], [4, 1, 10]]);
  assert.deepEqual(data.cashiers.map(r => [r.id, r.orderCount, r.revenue]), [[3, 2, 40.05], [null, 1, 10]]);
  assert.deepEqual(data.paymentMethods.map(r => [r.method, r.totalAmount, r.percent]),
    [['CASH', 30.05, 60], ['LINE_PAY', 10, 20], ['CARD', 10, 20]]);
  for (const group of [data.dailyRevenue, data.hourlyDistribution, data.cashiers]) {
    assert.equal(group.reduce((sum, row) => sum + Math.round(row.revenue * 100), 0), 5005);
    assert.equal(group.reduce((sum, row) => sum + row.orderCount, 0), 3);
  }
  const contents = await csv(7, data.snapshot);
  const lines = contents.split('\r\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[1], '2024-02-29 23:59:59,line,A1,cashier,小美收銀,LINE_PAY,10.00,10.00,0.00,10.00,0.00,10.00,10.00,0.00,0.00');
  assert.equal(lines[2], '2024-02-29 23:59:59,card,A1,,未記錄,CARD,10.00,10.00,0.00,10.00,0.00,10.00,10.00,0.00,0.00');
  assert.equal(lines[3], '2024-02-24 00:00:00,cash,A1,cashier,小美收銀,CASH,30.05,50.00,19.95,30.05,0.00,30.05,30.05,0.00,0.00');
});

test('零元訂單、平均值半分進位、佔比加總、同秒新單與帳務差額', async () => {
  await sale('free', now, 0);
  const zero = await report();
  assert.equal(zero.paymentMethods[0].percent, 0);
  assert.equal(zero.kpi.paidOrderCount, 1);
  await sale('one', now, 201, { method: 'CASH' });
  assert.equal((await report()).kpi.avgOrderValue, 1.01);
  assert.equal((await download(7, zero.snapshot)).status, 409);
  await sale('two', now, 201, { method: 'CARD' });
  await sale('three', now, 201, { method: 'LINE_PAY', lines: [[1, 190, 1]] });
  const data = await report();
  assert.deepEqual(data.paymentMethods.map(r => r.percent).sort(), [33.3, 33.3, 33.4]);
  assert.equal(data.kpi.totalRevenue, 6.03);
  assert.deepEqual(data.reconciliation, { mismatchCount: 1, itemDifference: 0.11 });
  assert.match(await csv(7, data.snapshot), /2\.01,2\.01,0\.00,1\.90,0\.11,2\.01/);
});

test('熱銷只列前八名，同名不同品項分開、同一品項調價後仍依各筆單價計算', async () => {
  const ids = [];
  for (let i = 0; i < 10; i++) {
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
    const price = i === 2 ? 200 : 100;
    await sale('item-' + i, now, price, { lines: [[ids[i], price, 1, 'SERVED', '今日特餐']] });
  }
  const data = await report();
  assert.equal(data.topItems.length, 8);
  assert.deepEqual(data.topItems.map(row => row.menuItemId), [ids[0], ids[2], ids[1], ...ids.slice(3, 8)]);
  assert.deepEqual(data.topItems[0], { menuItemId: ids[0], name: '今日特餐', totalQty: 3, totalRevenue: 2.75 });
  assert.equal(data.kpi.totalItemsSold, 12);
  assert.equal(data.kpi.totalRevenue, 12.75);
  assert.equal(data.kpi.paidOrderCount, 11);
  assert.equal((await csv(7, data.snapshot)).split('\r\n').length, 12);
});

test('CSV 保留時間、中文、逗號、換行與引號，文字欄位不執行試算表公式', async () => {
  await sql('INSERT INTO users (username, password_hash, display_name, role) VALUES (?, ?, ?, ?)',
    ['=1+1', 'disabled-test-account', '夜班,"小美"\r\n外場', 'CASHIER']);
  const [staff] = await sql("SELECT id FROM users WHERE username = '=1+1'");
  await sale('text', now, 1234, { cashier: staff.id });
  const content = await csv(7);
  assert.ok(content.includes(`2024-03-01 10:30:00,text,A1,'=1+1,"夜班,""小美""\r\n外場",CARD,12.34`));
  const res = await download(7);
  assert.match(res.headers.get('content-disposition'), /restaurant-revenue-2024-02-24_2024-03-01.csv/);
});

test('歷史展示 SQL 每張單的明細、訂單與付款相符，五單共 3535 元', async () => {
  const { dbConfig } = await import('../src/dbConfig.ts');
  assert.match(dbConfig.database, /^pos_test_[a-f0-9]{32}$/);
  const connection = await mysql.createConnection({ ...dbConfig, multipleStatements: true });
  try {
    await connection.query('SET timestamp = ?', [seconds(now)]);
    await connection.query(await readFile(new URL('../sql/demo_history.sql', import.meta.url), 'utf8'));
  } finally {
    await connection.end();
  }
  const data = await report();
  assert.equal(data.kpi.paidOrderCount, 5);
  assert.equal(data.kpi.totalRevenue, 3535);
  assert.deepEqual(data.reconciliation, { mismatchCount: 0, itemDifference: 0 });
  assert.equal(data.topItems.reduce((sum, item) => sum + item.totalRevenue, 0), 3535);
});
