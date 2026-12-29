import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { api, base, loginAs, startServer } from './environment.mjs';

let cashier, chef, boss;
// 啟動隔離資料庫與 API，取得各角色憑證。
before(async () => {
  await startServer();
  [cashier, chef, boss] = await Promise.all(['cashier', 'chef', 'boss'].map(loginAs));
});

/** 查詢外場桌次清單。 */
const tables = async () => (await api('/pos/tables', undefined, 'GET', cashier)).data.tables;
/**
 * 從外場快照取得指定桌次。
 * @param code 要查找的桌號
 */
const desk = async code => (await tables()).find(/* 依桌號比對目前桌次 */ table => table.table_code === code);
/**
 * 以顧客身分查詢本桌用餐資訊。
 * @param table 包含桌號和當次憑證的桌次
 */
const session = table => api(`/tables/${table.table_code}/session?token=${table.session_token}`);
/**
 * 向指定桌次送出外場操作。
 * @param table 目前桌次
 * @param name 外場動作路徑
 * @param data 要提交的內容
 * @param token 操作員登入憑證
 * @param method 使用的 HTTP 方法
 */
const action = (table, name, data = {}, token = cashier, method = 'POST') =>
  api(`/pos/tables/${table.id}/${name}`, { sessionToken: table.session_token, ...data }, method, token);
/**
 * 模擬外場開桌。
 * @param table 要開放的桌次
 * @param guestCount 登記人數
 * @param token 執行者的登入憑證
 */
const open = (table, guestCount, token) => action(table, 'open', { guestCount }, token);
/**
 * 變更開桌人數並檢查舊值。
 * @param table 測試桌次
 * @param expectedGuestCount 預期原人數
 * @param guestCount 新的用餐人數
 */
const guests = (table, expectedGuestCount, guestCount) =>
  action(table, 'guests', { guestCount, expectedGuestCount }, cashier, 'PATCH');
/**
 * 顧客直接掃碼下單。
 * @param table 包含桌號與憑證的桌次
 * @param items 點餐明細
 */
const place = (table, items) => api('/orders', {
  tableCode: table.table_code, sessionToken: table.session_token, items, requestId: randomUUID(),
});
const fries = { menuItemId: 4, quantity: 2, expectedUnitPrice: 120 }; // 兩份合併在同一行的測試薯條。
/**
 * 排序並行操作的回應方便比對。
 * @param results 要比較的 HTTP 回應清單
 */
const statuses = results => results.map(/* 擷取各請求的 HTTP 狀態碼 */ r => r.status).sort();

// 使用有效憑證和人數，只改變路徑中的桌位編號格式。
test('科學記號桌位編號不能修改既有桌次的用餐人數', async () => {
  const table = await desk('B2'); // 獨立開桌，驗證拒絕請求後人數仍為一人。
  assert.equal((await open(table, 1)).status, 200);
  assert.equal((await guests({ ...table, id: table.id + 'e0' }, 1, 2)).status, 400);
  assert.equal((await desk('B2')).guest_count, 1);
  assert.equal((await action(table, 'clear')).status, 200);
});

// 檢查開桌、人數衝突與自助點餐。
test('只有外場可開桌與調整人數，檢查容量、競爭和桌次，保留掃碼直接送單', async () => {
  const table = await desk('A1'); // 檢查容量和開桌權限的桌次。
  // 逐一測試其他職務不能開桌。
  for (const role of [chef, boss]) {
    assert.equal((await open(table, 1, role)).status, 403);
  }
  // 超出人數限制的測試值。
  for (const n of [0, 1.2, '1', table.capacity + 1]) {
    assert.equal((await open(table, n)).status, 400);
  }
  assert.deepEqual(statuses(await Promise.all([open(table, 2), open(table, 2)])), [200, 409]);
  const opened = await desk('A1'); // 開桌完成後的人數和桌況。
  assert.equal(opened.status, 'OCCUPIED');
  assert.equal(opened.guest_count, 2);
  assert.ok(Date.parse(opened.opened_at));
  assert.equal((await session(table)).data.table.guestCount, 2);
  assert.equal((await guests(table, 2, 1)).status, 200);
  assert.equal((await guests(table, 2, 2)).status, 409);
  assert.equal((await guests(table, 1, 3)).status, 400);
  assert.equal((await desk('A1')).opened_at, opened.opened_at);
  assert.equal((await action(table, 'clear')).status, 200);
  assert.equal((await open(table, 1)).status, 409);
  const next = await desk('A1'); // 重設後用來核對舊憑證的桌次。
  assert.equal(next.guest_count, null);
  assert.equal(next.opened_at, null);
  assert.equal((await place(next, [fries])).status, 201);
  assert.equal((await desk('A1')).guest_count, null);
  assert.ok(Date.parse((await desk('A1')).opened_at));
  assert.equal((await guests(next, null, 2)).status, 200);
  assert.equal((await session(next)).data.table.guestCount, 2);
});

/**
 * 模擬桌邊呼叫服務。
 * @param table 目前用餐桌次
 * @param kind 服務類別
 * @param note 給外場的補充說明
 * @param requestId 可重用的呼叫識別碼
 */
const call = (table, kind, note = '', requestId = randomUUID()) =>
  api(`/tables/${table.table_code}/requests`, { sessionToken: table.session_token, kind, note, requestId });
/**
 * 取消仍在等待的呼叫。
 * @param table 發出取消的桌次
 * @param id 服務紀錄編號
 */
const cancel = (table, id) =>
  api(`/tables/${table.table_code}/requests/${id}/cancel`, { sessionToken: table.session_token });
/**
 * 由員工受理或完成桌邊服務。
 * @param table 目標桌次
 * @param id 服務紀錄編號
 * @param status 下一個處理進度
 * @param role 員工登入憑證
 */
const handle = (table, id, status, role = cashier) =>
  action(table, 'requests/' + id, { status }, role, 'PATCH');

// 檢查服務去重、通知隔離及處理權限。
test('同桌呼叫去重，跨桌與錯誤職務不能處理，外場接手、完成和顧客撤回皆會同步', async t => {
  const table = await desk('B1'); // 發起服務需求的顧客桌次。
  const other = await desk('B2'); // 不應收到本桌通知的另一桌。
  assert.equal((await call(table, 'WATER')).status, 409);
  await open(table, 3);
  await open(other, 2);
  assert.equal((await call({ ...table, session_token: 'wrong' }, 'WATER')).status, 403);
  assert.equal((await call(table, 'invalid')).status, 400);
  assert.equal((await call(table, 'WATER', 'x'.repeat(81))).status, 400);
  // 前端安裝的即時通訊用戶端。
  const { io } = createRequire(new URL('../../client/package.json', import.meta.url))('socket.io-client');
  /**
   * 在期限內等候即時事件。
   * @param socket 監聽的連線
   * @param event 目標事件名稱
   */
  const wait = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(5000) });
  /**
   * 模擬獨立裝置連線並安排測試結束時斷開。
   * @param auth 握手時帶入的員工或桌次身分
   */
  async function connect(auth) {
    // 獨立的測試裝置連線。
    const client = io(base, { auth, transports: ['websocket'], forceNew: true, reconnection: false });
    // 結束測試後關閉裝置連線。
    t.after(() => client.disconnect());
    await wait(client, 'connect');
    return client;
  }
  const pos = await connect({ token: cashier }); // 外場接收服務需求的連線。
  assert.ok(await pos.timeout(3000).emitWithAck('join_room', 'pos'));
  // 本桌顧客的通知連線。
  const guest = await connect({ tableCode: 'B1', sessionToken: table.session_token });
  // 相鄰桌顧客的通知連線。
  const neighbor = await connect({ tableCode: 'B2', sessionToken: other.session_token });
  const unexpected = []; // 記錄不該跨桌傳送的通知。
  // 收集鄰桌意外收到的事件。
  neighbor.on('table_updated', data => unexpected.push(data));
  // 等候外場與本桌一起收到更新。
  const notify = Promise.all([wait(pos, 'table_updated'), wait(guest, 'table_updated')]);
  const key = randomUUID(); // 同一呼叫重送時使用的請求編號。
  // 並行重送服務請求的結果。
  const calls = await Promise.all([call(table, 'WATER', '三杯', key), call(table, 'WATER', '三杯', key)]);
  assert.deepEqual(statuses(calls), [200, 201]);
  await notify;
  const [entry] = (await desk('B1')).requests; // 外場在待辦看到的服務紀錄。
  assert.equal(entry.note, '三杯');
  assert.equal(entry.status, 'PENDING');
  assert.equal((await call(table, 'WATER')).status, 409);
  assert.equal((await call(table, 'UTENSILS', '', key)).status, 409);
  assert.equal((await cancel(other, entry.id)).status, 409);
  assert.equal((await handle(other, entry.id, 'ACCEPTED')).status, 409);
  assert.equal((await handle(table, entry.id, 'ACCEPTED', chef)).status, 403);
  assert.equal((await handle(table, entry.id, 'ACCEPTED', boss)).status, 403);
  assert.equal((await handle(table, entry.id, 'COMPLETED')).status, 409);
  const update = wait(guest, 'table_updated'); // 外場處理後顧客應收到的通知。
  // 同一服務遭並行處理的回應。
  const race = await Promise.all([handle(table, entry.id, 'ACCEPTED'), handle(table, entry.id, 'ACCEPTED')]);
  assert.deepEqual(statuses(race), [200, 409]);
  await update;
  assert.equal((await session(table)).data.requests[0].status, 'ACCEPTED');
  assert.ok((await desk('B1')).requests[0].accepted_by_name);
  assert.equal((await cancel(table, entry.id)).status, 409);
  assert.equal((await handle(table, entry.id, 'COMPLETED')).status, 200);
  assert.equal((await call(table, 'WATER', '三杯', key)).status, 200);
  assert.equal((await session(table)).data.requests[0].status, 'COMPLETED');
  assert.deepEqual((await desk('B1')).requests, []);
  const again = await call(table, 'WATER'); // 前一次處理後的同類服務需求。
  assert.equal(again.status, 201);
  assert.equal((await cancel(table, again.data.id)).status, 200);
  assert.equal((await session(table)).data.requests[0].status, 'CANCELLED');
  assert.deepEqual(unexpected, []);
  await call(table, 'ASSISTANCE');
  assert.equal((await action(table, 'clear')).status, 200);
  assert.equal((await call(table, 'WATER')).status, 403);
  const next = await desk('B1'); // 服務進度變更後的外場快照。
  assert.deepEqual((await session(next)).data.requests, []);
  assert.deepEqual(next.requests, []);
});

// 驗證部分送達時的取消和收款限制。
test('備妥即可逐項送餐，拒絕重複或越權，部分已送不得取消或提前結帳', async () => {
  const table = await desk('A2'); // 逐項備餐和送達的測試桌次。
  await open(table, 3);
  const coffee = { menuItemId: 5, expectedUnitPrice: 90, quantity: 1 }; // 搭配兩份薯條的另一行飲料。
  const { order } = (await place(table, [fries, coffee])).data; // 含不同站別餐點的訂單。
  /**
   * 推進指定明細的狀態。
   * @param index 明細索引
   * @param expectedStatus 預期原狀態
   * @param status 目標狀態
   * @param token 操作員的登入憑證
   */
  const update = (index, expectedStatus, status, token = chef) =>
    api(`/orders/${order.id}/items/${order.items[index].id}/status`, { expectedStatus, status }, 'PATCH', token);
  /**
   * 回報單一品項已送達。
   * @param index 要送餐的明細索引
   * @param token 用於檢查送餐權限的員工憑證
   */
  const serve = (index, token = cashier) => update(index, 'READY', 'SERVED', token);
  /** 以同一張帳單測試部分送達及全部送達時的收款限制。 */
  const pay = () => action(table, 'checkout', { orderIds: [order.id], expectedTotal: 330, amountPaid: 350, method: 'CASH' });
  assert.equal((await serve(0)).status, 409);
  await update(0, 'PENDING', 'PREPARING');
  await update(0, 'PREPARING', 'READY');
  assert.equal((await serve(0, chef)).status, 403);
  assert.equal((await serve(0, boss)).status, 403);
  assert.deepEqual(statuses(await Promise.all([serve(0), serve(0)])), [200, 409]);
  const current = (await desk('A2')).orders[0]; // 外場此刻看到的逐項狀態。
  assert.equal(current.status, 'PREPARING');
  assert.ok(Date.parse(current.items[0].served_at));
  assert.deepEqual(current.items.map(/* 比對每行的進度 */ i => i.status), ['SERVED','PENDING']);
  // 內場應繼續顯示的未送達餐點。
  const kds = (await api('/orders/active', undefined, 'GET', chef)).data.orders;
  assert.deepEqual(kds.find(/* 依訂單編號查找看板單據 */ o => o.id === order.id).items.map(/* 確認送達的行已從內場移除 */ i => i.id), [order.items[1].id]);
  assert.equal((await api('/orders/' + order.id + '/status', {
    expectedStatus: 'PREPARING', status: 'CANCELLED', expectedPendingIds: [order.items[1].id],
  }, 'PATCH', cashier)).status, 409);
  assert.equal((await pay()).status, 409);
  await update(1, 'PENDING', 'PREPARING');
  assert.equal((await update(1, 'PREPARING', 'READY')).data.status, 'READY');
  assert.equal((await pay()).status, 409);
  assert.equal((await serve(1)).data.status, 'SERVED');
  await call(table, 'WATER');
  await call(table, 'CHECKOUT');
  const result = await pay(); // 所有品項送達後的付款結果。
  assert.equal(result.data.receipt.changeGiven, 20);
  assert.deepEqual((await session(table)).data.requests.map(/* 比對同時操作的回應 */ r => r.status), ['COMPLETED', 'CANCELLED']);
  assert.deepEqual((await desk('A2')).requests, []);
  assert.equal((await call(table, 'WATER')).status, 409);
  assert.equal((await guests(table, 3, 4)).status, 409);
  assert.equal((await action(table, 'clear')).status, 200);
});
