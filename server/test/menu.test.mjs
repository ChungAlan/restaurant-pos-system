import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { api, base, loginAs, startServer } from './environment.mjs';

let boss, cashier, chef;
before(async () => {
  await startServer();
  [boss, cashier, chef] = await Promise.all(['boss', 'cashier', 'chef'].map(loginAs));
});

const admin = (path, data, method) => api('/admin/' + path, data, method, boss);
const menu = async () => (await api('/menu')).data;

test('新展示站內建飲品規格，顧客能選甜度、冰量並加珍珠', async () => {
  const data = await menu();
  const drink = data.items.find(item => item.name === '鮮奶冬瓜檸檬');
  const groups = drink.groupIds.map(id => data.groups.find(g => g.id === id));
  assert.deepEqual(groups.map(g => g.name), ['甜度', '冰量', '飲品加料']);
  const ids = ['微糖', '少冰', '珍珠'].map((label, i) => groups[i].choices.find(c => c.name === label).id);
  const result = await place(await table('A2'), [{
    menuItemId: drink.id, choiceIds: ids, quantity: 1, expectedUnitPrice: 95,
  }]);
  assert.equal(result.status, 201);
  assert.equal(result.data.order.total_amount, 95);
  assert.equal((await status(result.data.order, 'PENDING', 'CANCELLED', cashier)).status, 200);
});

test('只有老闆可維護分類，顧客按指定順序看到分類，有餐點的分類不得刪除', async () => {
  const category = { name: '冰品', sortOrder: 12 };
  for (const token of [chef, cashier]) {
    assert.equal((await api('/admin/categories', category, 'POST', token)).status, 403);
  }
  const created = await admin('categories', category);
  assert.equal(created.status, 201);
  const path = 'categories/' + created.data.id;
  assert.equal((await admin(path, { name: '季節冰品', sortOrder: 0 }, 'PATCH')).status, 200);
  assert.equal((await menu()).categories[0].name, '季節冰品');
  assert.equal((await admin('categories/1', {}, 'DELETE')).status, 409);
  assert.equal((await admin(path, {}, 'DELETE')).status, 200);
  assert.ok(!(await menu()).categories.some(c => c.id === created.data.id));
});

test('餐點可換分類、改名、標籤、補庫存及上傳照片，格式錯誤不改動原餐點', async () => {
  const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const created = await admin('menu', { categoryId: 1, name: '茶', price: 30, stock: 2 });
  assert.equal(created.status, 201);
  const id = created.data.id;
  const update = body => admin('menu/' + id, body, 'PATCH');
  const get = async () => (await menu()).items.find(item => item.id === id);
  assert.equal((await update({
    categoryId: 3, name: '阿薩姆', description: '熱泡', tags: ['招牌', '無糖'], photo,
    price: 52.5, stock: 4, expectedStock: 2,
  })).status, 200);
  const item = await get();
  assert.equal(item.name, '阿薩姆');
  assert.equal(item.description, '熱泡');
  assert.equal(item.category_id, 3);
  assert.deepEqual(item.tags, ['招牌', '無糖']);
  assert.equal(item.stock, 4);
  assert.equal(Number(item.price), 52.5);
  assert.match(item.image_url, /^\/api\/menu\/photos\//);
  const image = await fetch(base + item.image_url);
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type'), /^image\//);
  assert.equal((await update({ photo: 'data:image/png;base64,dGVzdA==', name: '無效' })).status, 400);
  assert.deepEqual(await get(), item);
  assert.equal((await update({ isAvailable: false })).status, 200);
  assert.equal(await get(), undefined);
  assert.equal((await update({ isAvailable: true, photo: null })).status, 200);
  assert.equal((await get()).image_url, null);
  assert.equal((await fetch(base + item.image_url)).status, 404);
});

const choice = (name, price = 0, available = true) => ({ name, price, available });
const group = async (name, min, max, choices) => {
  const result = await admin('groups', { name, min, max, choices });
  assert.equal(result.status, 201, result.data.message);
  return (await admin('menu')).data.groups.find(g => g.id === result.data.id);
};

test('共用群組可跨餐點套用，限制選擇數量，防止不合法加價與同時覆寫', async () => {
  const g = await group('溫度', 1, 1, [choice('冰'), choice('熱', 5)]);
  assert.ok(!(await menu()).groups.some(row => row.id === g.id));
  for (const id of [5, 6]) {
    assert.equal((await admin('menu/' + id, { groupIds: [g.id] }, 'PATCH')).status, 200);
  }
  const path = 'groups/' + g.id;
  assert.equal((await admin(path, {}, 'DELETE')).status, 409);
  for (const change of [{ min: 2 }, { max: 3 }, { choices: [choice('熱', -1)] },
    { choices: [choice('熱', 1.234)] }, { choices: [choice('熱'), choice('熱')] }]) {
    assert.equal((await admin(path, { ...g, ...change }, 'PUT')).status, 400);
  }
  const edit = { ...g, choices: [g.choices[0], { ...g.choices[1], price: 6, available: false }] };
  assert.equal((await admin(path, edit, 'PUT')).status, 200);
  assert.equal((await admin(path, g, 'PUT')).status, 409);
  const data = await menu();
  assert.equal(data.groups.find(row => row.id === g.id).choices[1].available, false);
  for (const id of [5, 6]) {
    assert.deepEqual(data.items.find(item => item.id === id).groupIds, [g.id]);
    assert.equal((await admin('menu/' + id, { groupIds: [] }, 'PATCH')).status, 200);
  }
  assert.equal((await admin(path, {}, 'DELETE')).status, 200);
});

async function table(code) {
  const tables = await api('/pos/tables', undefined, 'GET', cashier);
  const t = tables.data.tables.find(row => row.table_code === code);
  return { tableCode: code, sessionToken: t.session_token, id: t.id };
}

const place = (desk, items, requestId = randomUUID()) => api('/orders', { ...desk, items, requestId });
const status = (order, from, to, role) =>
  api('/orders/' + order.id + '/status', { expectedStatus: from, status: to }, 'PATCH', role);

test('後端驗證必選、複選上限、停售、跨品項、偽造金額，規格共用庫存且重送及取消只計一次', async () => {
  const desk = await table('A1');
  const size = await group('份量', 1, 1, [choice('小份'), choice('大份', 10.25)]);
  const extras = await group('加料', 0, 2, [choice('蛋', 15), choice('肉', 50.1), choice('起司', 5), choice('蝦', 10, false)]);
  const other = await group('其他', 0, 1, [choice('醬包')]);
  const item = await admin('menu', { categoryId: 1, name: '燒肉飯', price: 100.1, stock: 3, groupIds: [size.id, extras.id] });
  const [small, big] = size.choices.map(c => c.id);
  const [egg, meat, cheese, shrimp] = extras.choices.map(c => c.id);
  const plain = { menuItemId: item.data.id, quantity: 1, expectedUnitPrice: 100.1, choiceIds: [small] };
  const loaded = { ...plain, quantity: 2, choiceIds: [meat, egg, big], expectedUnitPrice: 175.45, note: '蛋分開' };
  for (const bad of [
    { choiceIds: [] }, { choiceIds: [small, big], expectedUnitPrice: 110.35 },
    { choiceIds: [small, egg, meat, cheese], expectedUnitPrice: 170.2 },
    { choiceIds: [small, shrimp], expectedUnitPrice: 110.1 }, { choiceIds: [small, other.choices[0].id] },
    { choiceIds: [small, small] }, { choiceIds: [big] }, { options: { 肉: '免費' } }, { note: 'x'.repeat(256) },
  ]) {
    assert.ok([400, 409].includes((await place(desk, [{ ...plain, ...bad }])).status), JSON.stringify(bad));
  }
  const stock = async () => (await menu()).items.find(row => row.id === plain.menuItemId).stock;
  assert.equal((await place(desk, [loaded, loaded])).status, 409);
  assert.equal(await stock(), 3);
  const requestId = randomUUID();
  const result = await place(desk, [plain, loaded], requestId);
  assert.equal(result.status, 201, result.data.message);
  assert.equal(result.data.order.total_amount, 451);
  assert.equal(await stock(), 0);
  assert.equal((await place(desk, [plain, { ...loaded, choiceIds: [big, egg, meat] }], requestId)).status, 200);
  assert.equal((await place(desk, [plain, { ...loaded, note: '不同內容' }], requestId)).status, 409);
  assert.equal((await status(result.data.order, 'PENDING', 'CANCELLED', cashier)).status, 200);
  assert.equal(await stock(), 3);
});

test('送單後改價或改名，內外場、收據、排行榜與營收 CSV 仍使用原本的加價和備註', async () => {
  const desk = await table('B2');
  const g = await group('配菜', 1, 1, [choice('玉米', 10.15)]);
  const meal = await admin('menu', { categoryId: 1, name: '沙拉', price: 50.1, groupIds: [g.id] });
  const item = { menuItemId: meal.data.id, expectedUnitPrice: 60.25, choiceIds: [g.choices[0].id], quantity: 2, note: '醬另外放' };
  const requestId = randomUUID();
  const { data: { order } } = await place(desk, [item], requestId);
  assert.equal(order.total_amount, 120.5);
  assert.equal((await admin('groups/' + g.id, { ...g, choices: [{ ...g.choices[0], price: 18 }] }, 'PUT')).status, 200);
  assert.equal((await place(desk, [item])).status, 409);
  assert.equal((await admin('menu/' + meal.data.id, { price: 55, name: '沙拉新版' }, 'PATCH')).status, 200);
  assert.equal((await place(desk, [item], requestId)).status, 200);
  const verify = line => {
    assert.equal(line.item_name_snapshot, '沙拉');
    assert.equal(line.item_note, '醬另外放');
    assert.equal(Number(line.base_price_snapshot), 50.1);
    assert.equal(Number(line.unit_price_snapshot), 60.25);
    assert.deepEqual(line.options_json, [{ groupId: g.id, groupName: '配菜', id: g.choices[0].id, name: '玉米', price: 10.15 }]);
  };
  verify((await api('/orders/active', undefined, 'GET', chef)).data.orders.find(o => o.id === order.id).items[0]);
  assert.equal((await status(order, 'PENDING', 'PREPARING', chef)).status, 200);
  assert.equal((await status(order, 'PREPARING', 'READY', chef)).status, 200);
  assert.equal((await status(order, 'READY', 'SERVED', cashier)).status, 200);
  const bill = (await api('/pos/tables', undefined, 'GET', cashier)).data.tables.find(t => t.id === desk.id);
  verify(bill.orders[0].items[0]);
  const paid = await api('/pos/tables/' + desk.id + '/checkout', {
    sessionToken: desk.sessionToken, orderIds: [order.id], expectedTotal: 120.5, amountPaid: 200, method: 'CASH',
  }, 'POST', cashier);
  assert.equal(paid.data.receipt.changeGiven, 79.5);
  verify(paid.data.receipt.items[0]);
  const report = (await admin('analytics')).data;
  assert.equal(report.kpi.totalRevenue, 120.5);
  assert.equal(report.modifierRevenue, 20.3);
  assert.equal(report.topItems[0].totalRevenue, 120.5);
  assert.equal(report.reconciliation.mismatchCount, 0);
  const csv = await fetch(base + '/api/admin/analytics/export', { headers: { Authorization: 'Bearer ' + boss } });
  assert.match(await csv.text(), /120\.50,200\.00,79\.50,120\.50,0\.00,120\.50,100\.20,20\.30/);
});
