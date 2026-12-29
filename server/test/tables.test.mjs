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
 * 核對原用餐憑證在移桌後是否仍有效。
 * @param table 帶有舊桌號和憑證的桌次
 */
const session = table => api(`/tables/${table.table_code}/session?token=${table.session_token}`);
/**
 * 執行需要桌次憑證的外場動作。
 * @param table 目前桌次快照
 * @param name 動作路徑
 * @param data 這次操作的附加參數
 * @param role 執行操作的員工憑證
 */
const action = (table, name, data = {}, role = cashier) =>
  api(`/pos/tables/${table.id}/${name}`, { sessionToken: table.session_token, ...data }, 'POST', role);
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

// 驗證移桌併桌的訂單歸屬、換碼及同步。
test('多人同桌送單可分辨點餐人，移桌與併桌保留訂單、服務及人數並同時換發桌次', async () => {
  const source = await desk('A1'); // 原先用餐的 A1 桌。
  const target = await desk('A2'); // 預計移入的 A2 桌。
  const other = await desk('B1'); // 併桌測試用的 B1 桌。
  /**
   * 攜帶兩桌當前快照進行移桌或併桌。
   * @param from 原桌次
   * @param to 目的桌次
   * @param role 執行移轉的員工憑證
   * @param overrides 刻意改動的請求欄位
   */
  const move = (from, to, role = cashier, overrides = {}) => action(from, 'transfer', {
    destinationId: to.id, destinationToken: to.session_token,
    mode: to.status === 'AVAILABLE' ? 'MOVE' : 'MERGE',
    guestCount: from.guest_count + to.guest_count,
    sourceCount: from.guest_count, destinationCount: to.guest_count,
    orderIds: [...from.orders, ...to.orders].map(/* 比對保留的原始訂單編號 */ o => o.id), ...overrides,
  }, role);
  await action(source, 'open', { guestCount: 2 });
  const key = randomUUID(); // 移桌前後核對重試行為的請求編號。
  // 原桌顧客的第一筆訂單。
  const first = await place(source, [fries], { guestLabel: '小明', requestId: key });
  assert.equal(first.data.order.guest_label, '小明');
  assert.equal((await place(source, [fries], { guestLabel: '小美', requestId: key })).status, 409);
  await place(source, [coffee], { guestLabel: '小美' });
  assert.deepEqual((await session(source)).data.orders.map(/* 核對點餐人稱呼 */ o => o.guest_label), ['小美', '小明']);
  assert.equal((await move(source, target)).status, 409);
  const current = await desk('A1'); // 移桌前重新讀取的來源桌況。
  assert.equal((await move(current, target, chef)).status, 403);
  assert.equal((await move(current, target, boss)).status, 403);
  assert.equal((await move(current, target, cashier, { destinationToken: 'expired' })).status, 409);
  await api('/tables/A1/requests', { sessionToken: current.session_token, requestId: randomUUID(), kind: 'WATER' });
  // 同時送出移轉操作的結果。
  const race = await Promise.all([move(current, target), move(current, target)]);
  assert.deepEqual(race.map(/* 比對並行移轉結果 */ r => r.status).sort(), [200,409]);
  assert.equal((await session(source)).status, 403);
  assert.equal((await session(target)).status, 403);
  assert.equal((await desk('A1')).status, 'AVAILABLE');
  const moved = await desk('A2'); // 確認接收原訂單和服務請求的目的桌。
  assert.equal(moved.unpaid_total, 210);
  assert.equal(moved.requests[0].kind, 'WATER');
  assert.equal(moved.opened_at, current.opened_at);
  await action(other, 'open', { guestCount: 2 });
  await place(other, [coffee]);
  const occupied = await desk('B1'); // 另一桌正在用餐的顧客資料。
  assert.equal((await move(occupied, moved, cashier, { mode: 'MOVE' })).status, 409);
  assert.equal((await move(occupied, moved, cashier, { guestCount: 5 })).status, 400);
  assert.equal((await move(occupied, moved)).status, 200);
  assert.equal((await session(moved)).status, 403);
  const merged = await desk('A2'); // 兩批客人併桌後的合併帳單。
  assert.equal(merged.guest_count, 4);
  assert.equal(merged.unpaid_total, 300);
  assert.equal(merged.orders.length, 3);
  assert.equal(merged.requests.length, 1);
  const tickets = (await get('/orders/active', chef)).orders; // 核對廚房出餐桌號的在製訂單。
  assert.ok(tickets.every(/* 確認看板全部改用目的桌號 */ o => o.table_code === 'A2'));
  assert.equal((await session(merged)).data.orders.find(/* 依原訂單編號查找移轉後的紀錄 */ o => o.id === first.data.order.id).guest_label, '小明');
});
