import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { api, loginAs, startServer } from './environment.mjs';

let cashier, chef, boss;
// 啟動隔離資料庫與 API，取得各角色憑證。
before(async () => {
  await startServer();
  [cashier, chef, boss] = await Promise.all(['cashier', 'chef', 'boss'].map(loginAs));
});

/**
 * 以指定身分查詢 API 並取出資料。
 * @param path 相對於 API 根目錄的路徑
 * @param role 測試員工登入憑證
 */
const get = async (path, role = cashier) => (await api(path, undefined, 'GET', role)).data;
/**
 * 從外場快照取得指定桌次。
 * @param code 要查找的桌號
 */
const desk = async code => (await get('/pos/tables')).tables.find(/* 依桌號比對目前桌次 */ table => table.table_code === code);
/**
 * 依目前桌次模擬顧客送單。
 * @param table 包含桌號與憑證的桌次
 * @param items 餐點明細清單
 * @param extra 覆寫重試編號或其他欄位的資料
 */
const place = (table, items, extra = {}) => api('/orders', {
  tableCode: table.table_code, sessionToken: table.session_token, items, requestId: randomUUID(), ...extra,
});
const fries = { menuItemId: 4, quantity: 1, expectedUnitPrice: 120 }; // 一份定價 120 元的測試薯條。
const coffee = { menuItemId: 5, quantity: 1, expectedUnitPrice: 90 }; // 一份定價 90 元的測試咖啡。

/** 以老闆身分讀取最新食材清單和配方。 */
const inventory = () => get('/admin/inventory', boss);
/**
 * 帶入最新餐點版本更新單份配方。
 * @param id 餐點編號
 * @param parts 每份所需的食材清單
 * @param role 發送更新的登入憑證
 */
const link = async (id, parts, role = boss) => {
  // 供修改配方時核對版本的餐點。
  const item = (await inventory()).items.find(/* 依餐點編號查找當前版本 */ row => row.id === id);
  return api('/admin/recipes/' + id, { parts, revision: item.revision }, 'PUT', role);
};
/**
 * 以外場所見進度取消訂單。
 * @param order 待取消訂單
 * @param expectedStatus 預期原進度
 * @param pending 預期仍未開工的明細編號
 */
const cancel = (order, expectedStatus = 'PENDING', pending) => api('/orders/' + order.id + '/status',
  { status: 'CANCELLED', expectedStatus, expectedPendingIds: pending }, 'PATCH', cashier);

// 檢查原料不足回滾、並行扣料和依原配方回補。
test('共用原料不足整單回滾，兩桌搶最後一份，配方改動後按舊快照回補', async () => {
  // 共用食材的初始庫存、單位與成本。
  const stock = { name: '海鹽', unit: 'g', stock: 10, threshold: 5, unitCost: 0.25 };
  assert.equal((await api('/admin/ingredients', stock, 'POST', chef)).status, 403);
  const added = await api('/admin/ingredients', stock, 'POST', boss); // 新建食材的回應。
  assert.equal(added.status, 201);
  const part = { ingredientId: added.data.id, quantity: 6 }; // 套用在測試餐點的單份耗用量。
  assert.equal((await link(4, [part], cashier)).status, 403);
  assert.equal((await link(4, [part, part])).status, 400);
  assert.equal((await link(4, [part])).status, 200);
  assert.equal((await link(5, [part])).status, 200);
  /** 讀取測試食材目前的庫存。 */
  const count = async () => (await inventory()).ingredients[0].stock;
  /** 讀取顧客菜單顯示的薯條可售量。 */
  const available = async () => (await get('/menu')).items.find(/* 核對薯條的可售份數 */ i => i.id === 4).stock;
  assert.equal(await available(), 1);
  const a = await desk('A1'), b = await desk('A2'); // a 和 b 是兩桌不同的顧客，同時點餐會爭用最後一份原料。
  assert.equal((await place(a, [fries, coffee])).status, 409);
  assert.equal(await count(), 10);
  const race = await Promise.all([place(a, [fries]), place(b, [fries])]); // 同時送單的兩個結果。
  assert.deepEqual(race.map(/* 比對競爭下單的狀態碼 */ r => r.status).sort(), [201, 409]);
  assert.equal(await count(), 4);
  assert.equal(await available(), 0);
  assert.equal((await link(4, [{ ...part, quantity: 2 }])).status, 200);
  // 成功取得最後一份庫存的訂單。
  const order = race.find(/* 只取得成功建立的訂單 */ r => r.status === 201).data.order;
  assert.equal((await cancel(order)).status, 200);
  assert.equal((await cancel(order)).status, 409);
  assert.equal(await count(), 10);
  assert.equal(await available(), 5);

  const row = (await inventory()).ingredients[0]; // 盤點前的食材及版本快照。
  /** 以同一庫存版本執行盤點，驗證過期寫入會被拒絕。 */
  const update = () => api('/admin/ingredients/' + row.id, {
    revision: row.revision, stock: 20, unitCost: 0.35, threshold: 10, reason: '補貨',
  }, 'PATCH', boss);
  assert.equal((await update()).status, 200);
  assert.equal((await update()).status, 409);
  const mixed = (await place(a, [fries, coffee])).data.order; // 測試部分開工取消的混合訂單。
  assert.equal(await count(), 12);
  assert.equal((await api(`/orders/${mixed.id}/items/${mixed.items[0].id}/status`, {
    status: 'PREPARING', expectedStatus: 'PENDING',
  }, 'PATCH', chef)).status, 200);
  assert.equal((await cancel(mixed, 'PREPARING', [mixed.items[1].id])).status, 200);
  assert.equal(await count(), 18);
  assert.equal((await inventory()).movements[0].delta, 6);
  assert.equal((await link(4, [])).status, 200);
});
